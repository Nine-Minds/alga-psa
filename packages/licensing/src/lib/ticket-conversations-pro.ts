import { TIER_FEATURES, tierHasFeature } from '@alga-psa/types';
import { isEnterprise } from '@alga-psa/core/features';
import { resolveTenantTier } from './tenant-tier';

/**
 * Whether this tenant may use the Pro parts of ticket conversations (email
 * conversations, held-reply release, AI). Every Pro entry point asks this.
 *
 * Closed on Community, unlike `assertTierAccess` / `assertTenantTierAccess`, which
 * allow everything there. Edition and tier only: the rollout flag and the
 * `ticket-conversations` capability gate are separate checks the caller still makes.
 * Needs no session, so workers can call it. A failed tier lookup rejects.
 */
export async function isTicketConversationsProAvailable(tenantId: string): Promise<boolean> {
  if (!isEnterprise) return false;

  return tierHasFeature(await resolveTenantTier(tenantId), TIER_FEATURES.TICKET_CONVERSATIONS_PRO);
}
