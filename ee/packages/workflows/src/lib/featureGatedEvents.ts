import {
  isFeatureFlagEnabled,
  resolveFlagTargeting,
  type FeatureFlagContext,
} from '@alga-psa/core/features';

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
  const enabled = await isMarketplaceCoreWorkflowFlagEnabled(context, env);
  return enabled ? new Set<string>() : MARKETPLACE_GATED_EVENT_SET;
}

export async function isWorkflowEventVisibleForTenant(
  eventType: string,
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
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
  if (
    !events.some(
      (entry) =>
        typeof entry.event_type === 'string' &&
        isMarketplaceGatedWorkflowEventType(entry.event_type)
    )
  ) {
    return [...events];
  }
  const hidden = await getHiddenWorkflowEventTypes(context, env);
  if (hidden.size === 0) {
    return [...events];
  }
  return events.filter(
    (entry) => typeof entry.event_type !== 'string' || !hidden.has(entry.event_type)
  );
}

export async function filterVisibleWorkflowSchemaRefs(
  refs: readonly string[],
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  if (!refs.some((ref) => isMarketplaceGatedPayloadSchemaRef(ref))) {
    return [...refs];
  }
  const enabled = await isMarketplaceCoreWorkflowFlagEnabled(context, env);
  if (enabled) {
    return [...refs];
  }
  return refs.filter((ref) => !isMarketplaceGatedPayloadSchemaRef(ref));
}
