'use server';

import { getApiKeyUserOverride, withAuth } from '@alga-psa/auth';
import { getConversation, isConversationUuid, isTicketConversationsOpen } from '@alga-psa/conversations/server';
import { evaluateFeatureFlag } from '@alga-psa/core/features';
import { createTenantKnex } from '@alga-psa/db';
import { getExperimentalFeaturesForTenant } from '@alga-psa/tenancy/server/tenantSettings';
import type { IUserWithRoles } from '@alga-psa/types';
import { nativeTicketConversationAccess } from '@alga-psa/tickets/lib/conversations/ticketAccessProvider';
import { askConversationAi, listAskAiSources, type AskAiRequest } from './ask';
import { resolveConversationAiProvider } from './provider';
import { synthesizeConversation, type SynthesizeConversationInput, type SynthesizeConversationResult } from './synthesize';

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

async function synthesisAccess(user: IUserWithRoles, tenant: string, ticketId: string, sourceId: string | null) {
  if (user.user_type !== 'internal' || !isConversationUuid(ticketId) ||
      (sourceId !== null && !isConversationUuid(sourceId)) || !await available(user, tenant)) return null;
  try {
    const { knex } = await createTenantKnex();
    const actor = { tenant, userId: user.user_id };
    const owner = { tenant, ownerType: 'ticket', ownerId: ticketId };
    const access = await nativeTicketConversationAccess(knex, owner, actor);
    if (access.status !== 'allowed' || !access.canWrite) return null;
    if (sourceId !== null && !await getConversation(knex, actor, owner, sourceId)) return null;
    return { knex, actor };
  } catch {
    return null;
  }
}

export const canSynthesizeTicketConversation = withAuth(async (
  user, { tenant }, ticketId: string, sourceConversationId: string | null,
) => Boolean(await synthesisAccess(user, tenant, ticketId, sourceConversationId)));

type SynthesisRequest = Omit<SynthesizeConversationInput, 'actor' | 'ticketId'>;

export const submitTicketConversationSynthesis = withAuth(async (
  user, { tenant }, ticketId: string, request: SynthesisRequest,
): Promise<SynthesizeConversationResult> => {
  const output = request?.output;
  if (!request || (output?.kind !== 'ticket_stream' &&
      (output?.kind !== 'conversation' || !isConversationUuid(output.conversationId))) ||
      !Number.isInteger(request.expectedDraftRevision) || request.expectedDraftRevision < 0 ||
      request.expectedDraftRevision >= 2147483647 ||
      (request.confirmedReplacementRevision !== undefined &&
        request.confirmedReplacementRevision !== request.expectedDraftRevision)) return { status: 'refused' };

  const { sourceConversationId, expectedDraftRevision, confirmedReplacementRevision } = request;
  const access = await synthesisAccess(user, tenant, ticketId, sourceConversationId);
  if (!access) return { status: 'unavailable' };
  return synthesizeConversation(access.knex, {
    actor: access.actor, ticketId, sourceConversationId, expectedDraftRevision, confirmedReplacementRevision, output,
  });
});
