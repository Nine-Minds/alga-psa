import {
  isFeatureFlagEnabled,
  resolveFlagTargeting,
  type FeatureFlagContext,
} from '@alga-psa/core/features';

import { isTicketConversationsOpen } from '@alga-psa/conversations/server';
import { getWorkflowEventSchemaRef } from '@alga-psa/event-schemas';

const conversationEvent = 'TICKET_CONVERSATION_MESSAGE_ADDED';
const conversationSchemaRef = getWorkflowEventSchemaRef(conversationEvent);

async function canSeeConversationEvent(tenantId: string | undefined): Promise<boolean> {
  return Boolean(tenantId && (
    await isTicketConversationsOpen(tenantId, 'start') ||
    await isTicketConversationsOpen(tenantId, 'serve')
  ));
}

export async function getHiddenConversationWorkflowEventNames(tenantId: string | null | undefined): Promise<string[]> {
  return await canSeeConversationEvent(tenantId ?? undefined) ? [] : [conversationEvent];
}

export async function isConversationWorkflowContractVisible(
  tenantId: string | null | undefined,
  eventNames: readonly unknown[],
  schemaRefs: readonly unknown[],
): Promise<boolean> {
  return (!eventNames.includes(conversationEvent) &&
    !schemaRefs.some((ref) => typeof ref === 'string' && ref.trim() === conversationSchemaRef)) ||
    canSeeConversationEvent(tenantId ?? undefined);
}

export async function isConversationWorkflowSchemaVisible(schemaRef: string, tenantId: string | undefined): Promise<boolean> {
  return isConversationWorkflowContractVisible(tenantId, [], [schemaRef]);
}

export async function filterConversationWorkflowSchemaRefs(refs: readonly string[], tenantId: string | undefined): Promise<string[]> {
  if (refs.includes(conversationSchemaRef) && !await canSeeConversationEvent(tenantId)) {
    return refs.filter((ref) => ref !== conversationSchemaRef);
  }
  return [...refs];
}

export const MARKETPLACE_CORE_FEATURE_FLAG = 'marketplace-core' as const;

export const MARKETPLACE_GATED_WORKFLOW_EVENT_TYPES = [
  'MARKETPLACE_ISSUE_OPENED',
  'MARKETPLACE_RENEWAL_WINDOW_DUE',
] as const;

export const MARKETPLACE_GATED_PAYLOAD_SCHEMA_REFS = [
  'payload.MarketplaceIssueOpened.v1',
  'payload.MarketplaceRenewalWindowDue.v1',
] as const;

const MARKETPLACE_GATED_EVENT_SET = new Set<string>(
  MARKETPLACE_GATED_WORKFLOW_EVENT_TYPES
);
const MARKETPLACE_GATED_SCHEMA_REF_SET = new Set<string>(
  MARKETPLACE_GATED_PAYLOAD_SCHEMA_REFS
);

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

function parseForcedFlagBoolean(
  flagKey: string,
  env: NodeJS.ProcessEnv = process.env
): boolean | null {
  const raw = env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    if (key !== flagKey) continue;
    const value = trimmed.slice(idx + 1).trim().toLowerCase();
    if (TRUE_VALUES.has(value)) return true;
    if (FALSE_VALUES.has(value)) return false;
  }
  return null;
}

function flagsAreGloballyDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const serverRaw = env.DISABLE_FEATURE_FLAGS;
  const publicRaw = env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
  return (
    (typeof serverRaw === 'string' && TRUE_VALUES.has(serverRaw.toLowerCase())) ||
    (typeof publicRaw === 'string' && TRUE_VALUES.has(publicRaw.toLowerCase()))
  );
}

/**
 * Resolve whether `marketplace-core` is enabled for Workflow Designer & Events
 * Catalog visibility.
 *
 * Precedence:
 *   1. `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE` (server-only, tenant-authoritative)
 *   2. `DISABLE_FEATURE_FLAGS` / `NEXT_PUBLIC_DISABLE_FEATURE_FLAGS`
 *   3. `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=marketplace-core:true|false` (local dev/QA)
 *   4. PostHog server-side evaluation via `isFeatureFlagEnabled` (default: `false`)
 */
export async function isMarketplaceCoreWorkflowFlagEnabled(
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const targeted = resolveFlagTargeting(
    MARKETPLACE_CORE_FEATURE_FLAG,
    context.tenantId,
    env
  );
  if (targeted !== null) {
    return targeted;
  }

  if (flagsAreGloballyDisabled(env)) {
    return true;
  }

  const forced = parseForcedFlagBoolean(MARKETPLACE_CORE_FEATURE_FLAG, env);
  if (forced !== null) {
    return forced;
  }

  return isFeatureFlagEnabled(MARKETPLACE_CORE_FEATURE_FLAG, context);
}

export function isMarketplaceGatedWorkflowEventType(eventType: string): boolean {
  return MARKETPLACE_GATED_EVENT_SET.has(eventType);
}

export function isMarketplaceGatedPayloadSchemaRef(schemaRef: string): boolean {
  return MARKETPLACE_GATED_SCHEMA_REF_SET.has(schemaRef);
}

export async function getHiddenWorkflowEventTypes(
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<ReadonlySet<string>> {
  const [marketplaceVisible, conversationVisible] = await Promise.all([
    isMarketplaceCoreWorkflowFlagEnabled(context, env),
    canSeeConversationEvent(context.tenantId),
  ]);
  const hidden = new Set<string>(marketplaceVisible ? [] : MARKETPLACE_GATED_EVENT_SET);
  if (!conversationVisible) hidden.add(conversationEvent);
  return hidden;
}

export async function isWorkflowEventVisibleForTenant(
  eventType: string,
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (eventType === conversationEvent) {
    return canSeeConversationEvent(context.tenantId);
  }
  if (!isMarketplaceGatedWorkflowEventType(eventType)) {
    return true;
  }
  return isMarketplaceCoreWorkflowFlagEnabled(context, env);
}

export async function filterVisibleWorkflowEvents<
  T extends { event_type?: string | null }
>(
  events: readonly T[],
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<T[]> {
  const [hideMarketplace, hideConversation] = await Promise.all([
    events.some((entry) => isMarketplaceGatedWorkflowEventType(entry.event_type ?? '')) &&
      !await isMarketplaceCoreWorkflowFlagEnabled(context, env),
    events.some((entry) => entry.event_type === conversationEvent) &&
      !await canSeeConversationEvent(context.tenantId),
  ]);
  return events.filter((entry) =>
    !(hideMarketplace && isMarketplaceGatedWorkflowEventType(entry.event_type ?? '')) &&
    !(hideConversation && entry.event_type === conversationEvent)
  );
}

export async function filterVisibleWorkflowSchemaRefs(
  refs: readonly string[],
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  const visible = await filterConversationWorkflowSchemaRefs(refs, context.tenantId);
  if (visible.some(isMarketplaceGatedPayloadSchemaRef) && !await isMarketplaceCoreWorkflowFlagEnabled(context, env)) {
    return visible.filter((ref) => !isMarketplaceGatedPayloadSchemaRef(ref));
  }
  return visible;
}
