import logger from '@alga-psa/core/logger';
import { isEnterprise } from '@alga-psa/core/features';
import { getConnection, isTenantSuspended } from '@alga-psa/db';
import {
  getChatChannelProvider,
  listChatChannelProviders,
  type ChatChannelDeliveryResult,
  type ChatChannelProviderListResult,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

/**
 * CE-safe delegator for provider-agnostic chat channel discovery and delivery.
 *
 * This module holds no chat-vendor logic of its own. In Community Edition
 * (`!isEnterprise`) it short-circuits immediately without importing the
 * edition seam. In Enterprise Edition it lazily resolves
 * `@alga-psa/ee-stubs/lib/notifications/chatChannelProviders` once, ensures EE
 * providers are registered, and delegates listing and card delivery.
 */

interface ChatChannelProvidersSeamModule {
  ensureChatChannelProvidersRegistered?: () => Promise<void> | void;
  listChatChannelProvidersImpl?: (tenantId: string) => Promise<ChatChannelProviderListResult[]>;
  deliverChatTicketCardImpl?: (
    payload: ChatTicketCardPayload
  ) => Promise<ChatChannelDeliveryResult>;
}

let chatChannelSeamModulePromise: Promise<ChatChannelProvidersSeamModule | null> | null = null;

async function loadChatChannelSeamModule(): Promise<ChatChannelProvidersSeamModule | null> {
  if (!chatChannelSeamModulePromise) {
    chatChannelSeamModulePromise = import(
      '@alga-psa/ee-stubs/lib/notifications/chatChannelProviders'
    )
      .then((mod) => mod as ChatChannelProvidersSeamModule)
      .catch((error) => {
        logger.warn('[ChatChannelDelivery] Failed to load chat channel provider seam', {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
  }

  return chatChannelSeamModulePromise;
}

export async function listChatChannels(
  tenantId: string
): Promise<ChatChannelProviderListResult[]> {
  if (!isEnterprise) {
    return [];
  }

  const seam = await loadChatChannelSeamModule();
  if (!seam) {
    return [];
  }

  if (typeof seam.listChatChannelProvidersImpl === 'function') {
    return seam.listChatChannelProvidersImpl(tenantId);
  }

  if (typeof seam.ensureChatChannelProvidersRegistered !== 'function') {
    return [];
  }

  await seam.ensureChatChannelProvidersRegistered();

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
        logger.warn('[ChatChannelDelivery] Provider failed to list chat channels', {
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

export async function deliverChatTicketCard(
  payload: ChatTicketCardPayload
): Promise<ChatChannelDeliveryResult> {
  if (!isEnterprise) {
    return { status: 'skipped', reason: 'ce_unavailable' };
  }

  if (await isTenantSuspended(await getConnection(payload.tenantId), payload.tenantId)) {
    return { status: 'skipped', reason: 'tenant_suspended' };
  }

  const seam = await loadChatChannelSeamModule();
  if (!seam) {
    return { status: 'skipped', reason: 'delivery_unavailable' };
  }

  if (typeof seam.deliverChatTicketCardImpl === 'function') {
    return seam.deliverChatTicketCardImpl(payload);
  }

  if (typeof seam.ensureChatChannelProvidersRegistered !== 'function') {
    return { status: 'skipped', reason: 'delivery_unavailable' };
  }

  await seam.ensureChatChannelProvidersRegistered();

  const provider = getChatChannelProvider(payload.destination.provider);
  if (!provider) {
    return { status: 'skipped', reason: 'provider_not_found' };
  }

  return provider.sendTicketCard(payload);
}
