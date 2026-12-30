'use server';

import { getApiKeyUserOverride, withAuth } from '@alga-psa/auth';
import { isTicketConversationsOpen } from '@alga-psa/conversations/server';
import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { createTenantKnex } from '@alga-psa/db';
import { getExperimentalFeaturesForTenant } from '@alga-psa/tenancy/server/tenantSettings';
import type { IUserWithRoles } from '@alga-psa/types';
import { askConversationAi, listAskAiSources, type AskAiRequest } from './ask';
import { resolveConversationAiProvider } from './provider';

async function available(user: IUserWithRoles, tenant: string): Promise<boolean> {
  if (getApiKeyUserOverride()) return false;
  try {
    // Starting an AI exchange requires the rollout flag even when ordinary conversation service continues.
    const flag = await evaluateFeatureFlag('ticket-conversations', { tenantId: tenant });
    return flag.status === 'evaluated' && flag.enabled && await isTicketConversationsOpen(tenant, 'serve') &&
      (await getExperimentalFeaturesForTenant(tenant, user)).aiAssistant &&
      (await resolveConversationAiProvider(tenant)).status === 'available';
  } catch {
    return false;
  }
}

export const getAskAiComposerSources = withAuth(async (user, { tenant }, ticketId: string, conversationId: string) => {
  if (!await available(user, tenant)) return null;
  const { knex } = await createTenantKnex();
  return listAskAiSources(knex, { actor: { tenant, userId: user.user_id }, ticketId, conversationId });
});

type ComposerRequest = Pick<AskAiRequest, 'operationId' | 'question'> & { sourceConversationIds: string[] };

export const submitAskAiComposerQuestion = withAuth(async (
  user, { tenant }, ticketId: string, conversationId: string, request: ComposerRequest,
) => {
  if (!await available(user, tenant)) return { status: 'unavailable' as const };
  if (!request || !Array.isArray(request.sourceConversationIds)) return { status: 'refused' as const };
  const { knex } = await createTenantKnex();
  const { operationId, question, sourceConversationIds } = request;
  return askConversationAi(knex, {
    actor: { tenant, userId: user.user_id }, ticketId, conversationId, operationId, question, sourceConversationIds,
  });
});
