/**
 * Provider-agnostic chat channel notification contract and in-memory registry.
 *
 * Board notification rules, ticket event subscribers, escalation sweeps, and
 * settings actions talk exclusively to these vendor-neutral domain types.
 * Enterprise Edition registers concrete chat platform providers into this
 * registry across the edition seam; Community Edition leaves the registry
 * empty by default.
 */

export type ChatChannelEventKind =
  | 'ticket_created'
  | 'status_entered'
  | 'customer_reply'
  | 'unassigned_escalation';

export interface ChatChannelDestination {
  /** Registered chat provider identifier. */
  provider: string;
  /** Provider-scoped external channel identifier. */
  channelId: string;
  /** Optional provider-scoped parent container/workspace identifier. */
  containerId?: string | null;
  /** Optional human-readable channel label for display and diagnostics. */
  displayName?: string | null;
}

export type ChatChannelReadinessStatus = 'ready' | 'setup_required' | 'unavailable';

export interface ChatChannelOption {
  provider: string;
  channelId: string;
  containerId?: string | null;
  displayName: string;
  containerName?: string | null;
  channelName?: string | null;
  /** True when the provider can currently deliver cards to this channel without additional setup. */
  ready?: boolean;
  /** Structured vendor-neutral readiness state for pickers and diagnostics. */
  readinessStatus?: ChatChannelReadinessStatus;
  /** Optional human-readable guidance when channel setup is incomplete. */
  readinessHint?: string | null;
}

export interface ChatChannelRemediationHint {
  code: string;
  message: string;
  /** Optional in-app settings path where an administrator can resolve the configuration gap. */
  settingsPath?: string | null;
  /** Optional missing capability or permission identifiers required for discovery or delivery. */
  missingPermissions?: string[];
}

export interface ChatChannelProviderListResult {
  provider: string;
  displayName: string;
  configured: boolean;
  available: boolean;
  channels: ChatChannelOption[];
  remediationHint?: ChatChannelRemediationHint | null;
}

export interface ChatTicketCardTicketSummary {
  ticketId: string;
  ticketNumber: string;
  title: string;
  descriptionExcerpt?: string | null;
  url?: string | null;
  boardId?: string | null;
  boardName?: string | null;
  statusId?: string | null;
  statusName?: string | null;
  isClosed?: boolean;
  priorityId?: string | null;
  priorityName?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  contactId?: string | null;
  contactName?: string | null;
  assignedTo?: string | null;
  assignedToName?: string | null;
  assignedTeamId?: string | null;
  assignedTeamName?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ChatTicketCardEscalationContext {
  elapsedMinutes: number;
  thresholdMinutes: number;
  reminderCount: number;
  maxReminders: number;
  repeatIntervalMinutes?: number | null;
  unassignedSince?: string | null;
}

export type ChatTicketCardCommentAuthorType = 'client' | 'internal' | 'system';

export interface ChatTicketCardCommentContext {
  commentId?: string | null;
  authorDisplayName: string;
  authorType: ChatTicketCardCommentAuthorType;
  body: string;
  excerpt?: string | null;
  isInternal?: boolean;
  createdAt?: string | null;
}

export interface ChatTicketCardStatusOption {
  id: string;
  name: string;
  isClosed?: boolean;
}

export interface ChatTicketCardAssigneeOption {
  id: string;
  displayName: string;
  email?: string | null;
}

export type ChatTicketCardActionKind =
  | 'claim'
  | 'assign'
  | 'change_status'
  | 'add_note'
  | 'reply_to_customer'
  | 'open_ticket';

export interface ChatTicketCardInteractiveContext {
  boardStatuses?: ChatTicketCardStatusOption[];
  assignableTechnicians?: ChatTicketCardAssigneeOption[];
  allowedActions?: ChatTicketCardActionKind[];
  capabilities?: Record<string, boolean>;
}

export interface ChatTicketCardPayload {
  eventKind: ChatChannelEventKind;
  tenantId: string;
  ticket: ChatTicketCardTicketSummary;
  escalation?: ChatTicketCardEscalationContext | null;
  comment?: ChatTicketCardCommentContext | null;
  interactiveContext?: ChatTicketCardInteractiveContext | null;
  acknowledgmentHint?: string | null;
  destination: ChatChannelDestination;
  dedupeKey: string;
  ruleId?: string | null;
  metadata?: Record<string, unknown>;
}

export type ChatChannelDeliveryResult =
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

export interface ChatChannelProvider {
  readonly id: string;
  readonly displayName: string;
  listChannels(tenantId: string): Promise<ChatChannelProviderListResult>;
  sendTicketCard(payload: ChatTicketCardPayload): Promise<ChatChannelDeliveryResult>;
}

const REGISTRY_SYMBOL = Symbol.for('alga.notifications.chatChannelProviders');

type GlobalWithChatChannelRegistry = typeof globalThis & {
  [REGISTRY_SYMBOL]?: Map<string, ChatChannelProvider>;
};

function getProviderRegistry(): Map<string, ChatChannelProvider> {
  const host = globalThis as GlobalWithChatChannelRegistry;
  if (!host[REGISTRY_SYMBOL]) {
    host[REGISTRY_SYMBOL] = new Map<string, ChatChannelProvider>();
  }
  return host[REGISTRY_SYMBOL];
}

function normalizeProviderId(providerId: string): string {
  return providerId.trim();
}

export function registerChatChannelProvider(provider: ChatChannelProvider): void {
  const normalizedId = normalizeProviderId(provider.id);
  if (!normalizedId) {
    throw new Error('ChatChannelProvider.id must be a non-empty string');
  }
  getProviderRegistry().set(normalizedId, provider);
}

export function getChatChannelProvider(providerId: string): ChatChannelProvider | undefined {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) {
    return undefined;
  }
  return getProviderRegistry().get(normalizedId);
}

export function listChatChannelProviders(): ChatChannelProvider[] {
  return Array.from(getProviderRegistry().values());
}

export function unregisterChatChannelProvider(providerId: string): boolean {
  const normalizedId = normalizeProviderId(providerId);
  if (!normalizedId) {
    return false;
  }
  return getProviderRegistry().delete(normalizedId);
}

export function clearChatChannelProvidersForTest(): void {
  getProviderRegistry().clear();
}
