/**
 * The one `ticket-conversations` guard for every entry point (actions, REST, jobs, subscribers,
 * inbound). Next-free, so workers can call it.
 *
 *   'start'  something new          : the rollout flag (`admits`)
 *   'serve'  what already exists    : the tenant has a conversation (`serves`), whatever the flag says
 *
 * `FORCE_CAPABILITIES=ticket-conversations:off` closes both and touches no data.
 */
import { admits, isCapabilityServed } from '@alga-psa/core/capability';
import { TICKET_CONVERSATIONS_CAPABILITY } from './participation';
import { ConversationError } from './errors';

export type TicketConversationsUse = 'start' | 'serve';

export async function isTicketConversationsOpen(tenantId: string, use: TicketConversationsUse): Promise<boolean> {
  return use === 'start'
    ? (await admits(TICKET_CONVERSATIONS_CAPABILITY, tenantId)).admitted
    : isCapabilityServed(TICKET_CONVERSATIONS_CAPABILITY, tenantId);
}

/** Throws `CONVERSATION_UNAVAILABLE`. `tenantId` must come from the authenticated session. */
export async function requireTicketConversations(tenantId: string, use: TicketConversationsUse): Promise<void> {
  if (!await isTicketConversationsOpen(tenantId, use)) throw new ConversationError('CONVERSATION_UNAVAILABLE');
}
