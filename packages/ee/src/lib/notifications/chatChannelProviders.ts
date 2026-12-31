/**
 * CE stub for the chat channel provider seam.
 *
 * Kept completely dependency-free (no workspace imports) to prevent Nx project
 * cycles through the edition stub package. Replaced by the Enterprise Edition
 * seam module in Enterprise builds.
 */

type ChatChannelReadinessStatus = 'ready' | 'setup_required' | 'unavailable';

interface ChatChannelOption {
  provider: string;
  channelId: string;
  containerId?: string | null;
  displayName: string;
  containerName?: string | null;
  channelName?: string | null;
  ready?: boolean;
  readinessStatus?: ChatChannelReadinessStatus;
  readinessHint?: string | null;
}

interface ChatChannelRemediationHint {
  code: string;
  message: string;
  settingsPath?: string | null;
  missingPermissions?: string[];
}

interface ChatChannelProviderListResult {
  provider: string;
  displayName: string;
  configured: boolean;
  available: boolean;
  channels: ChatChannelOption[];
  remediationHint?: ChatChannelRemediationHint | null;
}

type ChatChannelDeliveryResult =
  | {
      status: 'delivered';
      providerMessageId: string | null;
    }
  | {
      status: 'skipped';
      reason: string;
    }
  | {
      status: 'failed';
      errorCode: string;
      errorMessage: string;
      retryable: boolean;
    };

export async function ensureChatChannelProvidersRegistered(): Promise<void> {
  // No chat channel providers exist in Community Edition.
}

export async function listChatChannelProvidersImpl(
  tenantId: string
): Promise<ChatChannelProviderListResult[]> {
  void tenantId;
  return [];
}

export async function deliverChatTicketCardImpl(
  payload: unknown
): Promise<ChatChannelDeliveryResult> {
  void payload;
  return {
    status: 'skipped',
    reason: 'ce_unavailable',
  };
}
