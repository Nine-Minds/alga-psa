import logger from '@alga-psa/core/logger';
import { registerMicrosoftTeamsChatChannelProvider } from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider';
import {
  getChatChannelProvider,
  listChatChannelProviders,
  type ChatChannelDeliveryResult,
  type ChatChannelProviderListResult,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

/**
 * Enterprise Edition chat channel provider seam.
 *
 * Resolved via the `@alga-psa/ee-stubs/lib/notifications/chatChannelProviders`
 * alias on EE builds. Registers concrete EE chat channel providers idempotently
 * inside `ensureChatChannelProvidersRegistered()`.
 */

export async function ensureChatChannelProvidersRegistered(): Promise<void> {
  registerMicrosoftTeamsChatChannelProvider();
}

export async function listChatChannelProvidersImpl(
  tenantId: string
): Promise<ChatChannelProviderListResult[]> {
  await ensureChatChannelProvidersRegistered();

  const providers = listChatChannelProviders();
  if (providers.length === 0) {
    return [];
  }

  return Promise.all(
    providers.map(async (provider): Promise<ChatChannelProviderListResult> => {
      try {
        return await provider.listChannels(tenantId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('[ChatChannelProviders] Provider failed to list chat channels', {
          provider: provider.id,
          tenantId,
          error: message,
        });
        return {
          provider: provider.id,
          displayName: provider.displayName,
          configured: false,
          available: false,
          channels: [],
          remediationHint: {
            code: 'provider_error',
            message,
          },
        };
      }
    })
  );
}

export async function deliverChatTicketCardImpl(
  payload: ChatTicketCardPayload
): Promise<ChatChannelDeliveryResult> {
  await ensureChatChannelProvidersRegistered();

  const provider = getChatChannelProvider(payload.destination.provider);
  if (!provider) {
    return { status: 'skipped', reason: 'provider_not_found' };
  }

  return provider.sendTicketCard(payload);
}
