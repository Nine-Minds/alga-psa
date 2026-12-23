'use server'

import crypto from 'node:crypto';

import { createTenantKnex } from '@alga-psa/db';
import { isHeldForTenantImport } from '@alga-psa/jobs/lib/migrations/tenantHold';
import logger from '@alga-psa/core/logger';
import type { IUserWithRoles } from '@alga-psa/types';
import { z } from 'zod';

import { withAuth } from '@alga-psa/auth/withAuth';
import { getUserRoles } from '@alga-psa/auth/actions';
import {
  actionError,
  actionErrorFromValidationIssue,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { buildSignedWebhookRequestHeaders, buildWebhookEnvelope } from '@/lib/webhooks/processWebhookDeliveryJob';
import { performWebhookDeliveryRequest } from '@/lib/webhooks/delivery';
import { signRequest } from '@/lib/webhooks/sign';
import {
  enqueueDeliveryRetry,
  retryFailedDeliveriesForWebhook,
} from '@/lib/webhooks/deliveryRetry';
import { WEBHOOK_EVENT_NAMES, disallowedEventTypes } from '@/lib/webhooks/eventRegistry';
import { unevaluableEventFilterReason } from '@/lib/webhooks/eventFilterValidation';
import {
  WebhookManagedExternallyError,
  assertWebhookOperationAllowed,
  isTenantOwnedWebhook,
  type WebhookOwnerKind,
} from '@/lib/webhooks/ownerGuard';
import {
  webhookModel,
  type WebhookDeliveryProfileName,
  type WebhookDeliveryRecord,
  type WebhookRecord,
} from '@/lib/webhooks/webhookModel';
import { payloadFieldsByEntitySchema } from '@/lib/webhooks/payloadFields';

const webhookInputSchema = z.object({
  webhookId: z.string().guid().optional(),
  name: z.string().trim().min(1).max(255),
  url: z.string().url(),
  // Shape only: legacy names already stored on the webhook must round-trip. Registry membership is
  // enforced in saveWebhook against what the row already holds.
  eventTypes: z.array(z.string().trim().min(1)).min(1),
  customHeaders: z.record(z.string(), z.string()).default({}),
  entityIds: z.array(z.string().guid()).default([]),
  payloadFields: payloadFieldsByEntitySchema.optional(),
  retryConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  verifySsl: z.boolean().default(true),
  rateLimitPerMin: z.number().int().min(1).max(1000).default(100),
  isActive: z.boolean().default(true),
});

const DEFAULT_DELIVERY_PAGE_SIZE = 10;

type WebhookActionError = ActionMessageError | ActionPermissionError;

type WebhookUpsertResult =
  | {
      webhook: WebhookSettingsView;
      signingSecret: string | null;
    }
  | WebhookActionError;

export interface WebhookSettingsView {
  webhookId: string;
  name: string;
  url: string;
  method: string;
  eventTypes: string[];
  customHeaders: Record<string, string>;
  entityIds: string[];
  /**
   * Per-entity payload field allowlist (see schema above for shape semantics).
   * `null` = full payload for every entity (UI "select all" default).
   */
  payloadFields: Record<string, string[] | null> | null;
  retryConfig: Record<string, unknown> | null;
  verifySsl: boolean;
  rateLimitPerMin: number;
  isActive: boolean;
  totalDeliveries: number;
  successfulDeliveries: number;
  failedDeliveries: number;
  lastDeliveryAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  autoDisabledAt: string | null;
  successRate: number;
  healthStatus: 'healthy' | 'failing' | 'disabled';
  createdAt: string;
  updatedAt: string;
  ownerKind: WebhookOwnerKind;
  ownerUserId: string | null;
  /** Names are resolved for MCP subscriptions only, and only by the read actions. */
  ownerName: string | null;
  connectionName: string | null;
  expiresAt: string | null;
  deliveryProfile: WebhookDeliveryProfileName;
  /** Created by an MCP client: everything but pause, resume and delete is refused. */
  isMcpManaged: boolean;
  /** Set while the subscription is paused because its owner lost access. */
  accessPausedAt: string | null;
  subscriptionEvent: string | null;
}

export interface McpSubscriptionOwnerOption {
  ownerUserId: string;
  ownerName: string | null;
}

/** The two views of the Webhooks screen; they are never mixed. */
type WebhookListScope = 'tenant' | 'mcp';

export interface WebhookDeliveryView {
  deliveryId: string;
  eventId: string;
  eventType: string;
  status: string;
  attemptNumber: number;
  responseStatusCode: number | null;
  responseBody: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  nextRetryAt: string | null;
  attemptedAt: string;
  completedAt: string | null;
  isTest: boolean;
}

export interface WebhookDeliveryPage {
  data: WebhookDeliveryView[];
  page: number;
  limit: number;
  total: number;
}

function toIsoString(value: Date | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function deriveHealthStatus(webhook: WebhookRecord): 'healthy' | 'failing' | 'disabled' {
  if (!webhook.isActive || webhook.autoDisabledAt) {
    return 'disabled';
  }

  if (
    webhook.lastFailureAt &&
    (!webhook.lastSuccessAt || webhook.lastFailureAt > webhook.lastSuccessAt)
  ) {
    return 'failing';
  }

  return 'healthy';
}

function currentAccessPause(webhook: WebhookRecord): string | null {
  const { access_paused_at: pausedAt, failures_counted_from: resumedAt } = webhook.subscriptionMeta ?? {};
  if (webhook.isActive || !pausedAt) return null;
  // Resumed since: whatever paused it now is something else.
  return resumedAt && resumedAt > pausedAt ? null : pausedAt;
}

function mapWebhookView(webhook: WebhookRecord): WebhookSettingsView {
  return {
    webhookId: webhook.webhookId,
    name: webhook.name,
    url: webhook.url,
    method: webhook.method,
    eventTypes: webhook.eventTypes,
    customHeaders: webhook.customHeaders ?? {},
    entityIds: Array.isArray((webhook.eventFilter as { entity_ids?: unknown } | null)?.entity_ids)
      ? ((webhook.eventFilter as { entity_ids?: string[] }).entity_ids ?? [])
      : [],
    payloadFields: webhook.payloadFields ?? null,
    retryConfig: webhook.retryConfig ?? null,
    verifySsl: webhook.verifySsl,
    rateLimitPerMin: webhook.rateLimitPerMin,
    isActive: webhook.isActive,
    totalDeliveries: webhook.totalDeliveries,
    successfulDeliveries: webhook.successfulDeliveries,
    failedDeliveries: webhook.failedDeliveries,
    lastDeliveryAt: toIsoString(webhook.lastDeliveryAt),
    lastSuccessAt: toIsoString(webhook.lastSuccessAt),
    lastFailureAt: toIsoString(webhook.lastFailureAt),
    autoDisabledAt: toIsoString(webhook.autoDisabledAt),
    successRate: webhook.totalDeliveries > 0
      ? webhook.successfulDeliveries / webhook.totalDeliveries
      : 1,
    healthStatus: deriveHealthStatus(webhook),
    createdAt: new Date(webhook.createdAt).toISOString(),
    updatedAt: new Date(webhook.updatedAt).toISOString(),
    ownerKind: webhook.ownerKind ?? 'tenant',
    ownerUserId: webhook.ownerUserId ?? null,
    ownerName: null,
    connectionName: null,
    expiresAt: toIsoString(webhook.expiresAt ?? null),
    deliveryProfile: webhook.deliveryProfile ?? 'alga',
    isMcpManaged: !isTenantOwnedWebhook(webhook),
    accessPausedAt: currentAccessPause(webhook),
    subscriptionEvent: webhook.subscriptionMeta?.event_name ?? null,
  };
}

async function mapWebhookViewsWithOwners(tenant: string, webhooks: WebhookRecord[]): Promise<WebhookSettingsView[]> {
  const views = webhooks.map(mapWebhookView);
  if (!views.some((view) => view.isMcpManaged)) {
    return views;
  }
  const { describeMcpSubscriptionOwners } = await import('@product/mcp/entry');
  const owners = await describeMcpSubscriptionOwners(tenant, webhooks);
  return views.map((view) => ({ ...view, ...owners[view.webhookId] }));
}

function mapDeliveryView(delivery: WebhookDeliveryRecord): WebhookDeliveryView {
  return {
    deliveryId: delivery.deliveryId,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    status: delivery.status,
    attemptNumber: delivery.attemptNumber,
    responseStatusCode: delivery.responseStatusCode,
    responseBody: delivery.responseBody,
    errorMessage: delivery.errorMessage,
    durationMs: delivery.durationMs,
    nextRetryAt: toIsoString(delivery.nextRetryAt),
    attemptedAt: new Date(delivery.attemptedAt).toISOString(),
    completedAt: toIsoString(delivery.completedAt),
    isTest: delivery.isTest,
  };
}

/**
 * Webhook admin actions are gated on the same tenant-admin role check used by
 * the API Keys settings tab (`apiKeyRateLimitActions.assertTenantAdmin`). The
 * two tabs sit side-by-side under Settings → Security; gating them
 * identically keeps the access model consistent and avoids an asymmetric
 * RBAC story where a non-admin could manage webhooks but not API keys.
 */
async function checkWebhookPermission(user: IUserWithRoles, _action: string): Promise<ActionPermissionError | null> {
  const roles = await getUserRoles(user.user_id);
  const isAdmin = roles.some((role) => role.role_name.toLowerCase() === 'admin');
  if (isAdmin) {
    return null;
  }

  return permissionError('Permission denied: Admin access required', 'msp/profile:errors.permissions.adminRequired');
}

/** Runs a write that MCP-owned rows refuse, turning the refusal into a translated action error. */
async function withMcpOwnerRefusal<T>(
  run: () => T | Promise<T>,
): Promise<{ refused: false; value: T } | { refused: true; error: ActionMessageError }> {
  try {
    return { refused: false, value: await run() };
  } catch (error) {
    if (error instanceof WebhookManagedExternallyError) {
      return {
        refused: true,
        error: actionError(error.message, 'msp/profile:errors.webhooks.managedByMcp'),
      };
    }
    throw error;
  }
}

function normalizeCustomHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers)
      .map(([key, value]) => [key.trim(), value.trim()])
      .filter(([key, value]) => key.length > 0 && value.length > 0),
  );
}

function normalizeEntityIds(entityIds: string[]): string[] {
  return [...new Set(entityIds.map((value) => value.trim()).filter(Boolean))];
}

/**
 * The settings UI edits exactly one part of `event_filter`: the entity id list
 * behind its "Ticket Filter". `entity_types`, `conditions` and `tags` can only
 * be set through the REST API and are enforced at delivery time
 * (lib/webhooks/eventFilter.ts), so a UI save merges into the stored filter
 * instead of replacing the column - otherwise saving an unrelated field here
 * would silently drop those filters and widen delivery back to every event.
 */
function mergeEntityIdsIntoEventFilter(
  storedFilter: Record<string, unknown> | null | undefined,
  entityIds: string[],
): Record<string, unknown> | null {
  const preserved: Record<string, unknown> =
    storedFilter && typeof storedFilter === 'object' && !Array.isArray(storedFilter)
      ? Object.fromEntries(Object.entries(storedFilter).filter(([key]) => key !== 'entity_ids'))
      : {};

  if (entityIds.length > 0) {
    preserved.entity_ids = entityIds;
  }

  return Object.keys(preserved).length > 0 ? preserved : null;
}

export const listWebhookEvents = withAuth(async (user): Promise<string[] | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  return [...WEBHOOK_EVENT_NAMES];
});

export const listWebhooks = withAuth(async (
  user,
  _ctx,
  filters: { scope?: WebhookListScope; ownerUserId?: string } = {},
): Promise<WebhookSettingsView[] | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  const webhooks = await webhookModel.listByTenant(user.tenant, {
    ownerScope: filters.scope === 'mcp' ? 'mcp' : 'tenant',
    ownerUserId: filters.ownerUserId,
  });
  return mapWebhookViewsWithOwners(user.tenant, webhooks);
});

/** Everyone who owns an MCP subscription, for the owner filter. */
export const listMcpSubscriptionOwners = withAuth(async (
  user,
): Promise<McpSubscriptionOwnerOption[] | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  const webhooks = await webhookModel.listByTenant(user.tenant, { ownerScope: 'mcp' });
  const names = new Map<string, string | null>();
  for (const { ownerUserId, ownerName } of await mapWebhookViewsWithOwners(user.tenant, webhooks)) {
    if (ownerUserId) names.set(ownerUserId, names.get(ownerUserId) ?? ownerName);
  }
  return [...names]
    .map(([ownerUserId, ownerName]) => ({ ownerUserId, ownerName }))
    .sort((a, b) => (a.ownerName ?? '').localeCompare(b.ownerName ?? ''));
});

export const upsertWebhook = withAuth(async (
  user,
  _ctx,
  input: z.input<typeof webhookInputSchema>,
): Promise<WebhookUpsertResult> => {
  const parsedInput = webhookInputSchema.safeParse(input);
  if (!parsedInput.success) {
    const firstIssue = parsedInput.error.issues[0];
    return firstIssue?.message
      ? actionErrorFromValidationIssue(firstIssue)
      : actionError('Check the webhook settings and try again.', 'msp/profile:errors.webhooks.invalidInput');
  }

  const parsed = parsedInput.data;
  const action = parsed.webhookId ? 'update' : 'create';
  const permissionFailure = await checkWebhookPermission(user, action);
  if (permissionFailure) {
    return permissionFailure;
  }

  const existing = parsed.webhookId
    ? await webhookModel.getById(parsed.webhookId, user.tenant)
    : null;
  const existingEventTypes = existing?.eventTypes ?? [];
  const rejectedEventTypes = disallowedEventTypes(parsed.eventTypes, existingEventTypes);
  if (rejectedEventTypes.length > 0) {
    return actionError(
      `Unsupported event type: ${rejectedEventTypes.join(', ')}`,
      'msp/profile:errors.webhooks.unsupportedEventType',
      { eventTypes: rejectedEventTypes.join(', ') },
    );
  }

  const normalizedHeaders = normalizeCustomHeaders(parsed.customHeaders);
  const normalizedEntityIds = normalizeEntityIds(parsed.entityIds);
  const eventFilter = mergeEntityIdsIntoEventFilter(existing?.eventFilter, normalizedEntityIds);

  // This screen cannot show or edit the API-only filter parts, so it never
  // blocks the save on them; it does leave a trail when the chosen event types
  // no longer fit the preserved filter and the webhook will stop delivering.
  // The REST API rejects the same combination with a 400.
  const unevaluableFilter = unevaluableEventFilterReason(eventFilter, parsed.eventTypes);
  if (unevaluableFilter) {
    logger.warn(
      `[webhooks] tenant ${user.tenant} webhook ${parsed.webhookId ?? '(new)'} keeps an API-managed `
        + `event_filter that cannot match the selected event types; deliveries will stop: ${unevaluableFilter}`,
    );
  }

  if (parsed.webhookId) {
    const { webhookId } = parsed;
    const update = await withMcpOwnerRefusal(() => webhookModel.update(webhookId, user.tenant, {
      name: parsed.name,
      url: parsed.url,
      eventTypes: parsed.eventTypes,
      customHeaders: normalizedHeaders,
      eventFilter,
      payloadFields: parsed.payloadFields ?? null,
      retryConfig: parsed.retryConfig ?? null,
      verifySsl: parsed.verifySsl,
      rateLimitPerMin: parsed.rateLimitPerMin,
      isActive: parsed.isActive,
    }));

    if (update.refused === true) {
      return update.error;
    }
    const updated = update.value;
    if (!updated) {
      return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
    }

    return {
      webhook: mapWebhookView(updated),
      signingSecret: null as string | null,
    };
  }

  const signingSecret = crypto.randomBytes(32).toString('base64url');
  const created = await webhookModel.insert({
    tenant: user.tenant,
    name: parsed.name,
    url: parsed.url,
    eventTypes: parsed.eventTypes,
    customHeaders: normalizedHeaders,
    eventFilter,
    payloadFields: parsed.payloadFields ?? null,
    signingSecret,
    retryConfig: parsed.retryConfig ?? null,
    verifySsl: parsed.verifySsl,
    rateLimitPerMin: parsed.rateLimitPerMin,
    isActive: parsed.isActive,
    createdByUserId: user.user_id,
  });

  return {
    webhook: mapWebhookView(created),
    signingSecret,
  };
});

export const setWebhookActiveState = withAuth(async (
  user,
  _ctx,
  webhookId: string,
  isActive: boolean,
): Promise<WebhookSettingsView | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'update');
  if (permissionFailure) {
    return permissionFailure;
  }
  const updated = await webhookModel.update(webhookId, user.tenant, { isActive });
  if (!updated) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  return mapWebhookView(updated);
});

export const deleteWebhook = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<{ deleted: true; webhookId: string } | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'delete');
  if (permissionFailure) {
    return permissionFailure;
  }
  const deleted = await webhookModel.delete(webhookId, user.tenant);
  if (!deleted) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  return { deleted: true, webhookId };
});

export const rotateWebhookSecret = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<WebhookUpsertResult> => {
  const permissionFailure = await checkWebhookPermission(user, 'manage_security');
  if (permissionFailure) {
    return permissionFailure;
  }
  const signingSecret = crypto.randomBytes(32).toString('base64url');
  const rotation = await withMcpOwnerRefusal(() => webhookModel.update(webhookId, user.tenant, {
    signingSecret,
  }));

  if (rotation.refused === true) {
    return rotation.error;
  }
  const updated = rotation.value;
  if (!updated) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  return {
    webhook: mapWebhookView(updated),
    signingSecret,
  };
});

export const sendWebhookTest = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<{
  delivery: WebhookDeliveryView;
  success: boolean;
  statusCode: number | null;
  responseTimeMs: number | null;
  responseBody: string | null;
  errorMessage: string | null;
  testedAt: string;
} | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'test');
  if (permissionFailure) {
    return permissionFailure;
  }
  if (await isHeldForTenantImport((await createTenantKnex()).knex, user.tenant)) {
    return actionError('No webhook is sent until the full import into this workspace is confirmed.', 'msp/profile:errors.webhooks.tenantImportActive');
  }
  const webhook = await webhookModel.getById(webhookId, user.tenant);
  if (!webhook) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  const test = await withMcpOwnerRefusal(() => assertWebhookOperationAllowed(webhook, 'test'));
  if (test.refused === true) {
    return test.error;
  }

  const signingSecret = await webhookModel.getSigningSecret(webhookId, user.tenant);
  if (!signingSecret) {
    return actionError('Webhook signing secret is missing. Rotate the signing secret and try again.', 'msp/profile:errors.webhooks.signingSecretMissing');
  }

  const eventId = crypto.randomUUID();
  const deliveryId = crypto.randomUUID();
  const testedAt = new Date();
  const request = {
    webhookId,
    eventId,
    eventType: 'webhook.test',
    occurredAt: testedAt.toISOString(),
    payload: {
      webhook_id: webhookId,
      webhook_name: webhook.name,
      is_test: true,
    },
    attempt: 1,
  };
  const envelope = buildWebhookEnvelope(user.tenant, request);
  const requestBody = JSON.stringify(envelope);
  const signature = signRequest(
    signingSecret,
    requestBody,
    Math.floor(testedAt.getTime() / 1000),
  );
  const requestHeaders = buildSignedWebhookRequestHeaders({
    deliveryId,
    request,
    signature,
    customHeaders: webhook.customHeaders,
  });
  const deliveryResult = await performWebhookDeliveryRequest({
    webhook_id: webhookId,
    url: webhook.url,
    method: webhook.method,
    headers: requestHeaders,
    payload: envelope,
    verify_ssl: webhook.verifySsl,
  });

  const delivery = await webhookModel.recordDelivery({
    tenant: user.tenant,
    deliveryId,
    webhookId,
    eventId,
    eventType: 'webhook.test',
    requestHeaders,
    requestBody: envelope,
    responseStatusCode: deliveryResult.status_code ?? null,
    responseHeaders: deliveryResult.response_headers ?? null,
    responseBody: deliveryResult.response_body ?? null,
    status: deliveryResult.success ? 'delivered' : 'abandoned',
    attemptNumber: 1,
    durationMs: deliveryResult.duration_ms ?? null,
    errorMessage: deliveryResult.error_message ?? null,
    nextRetryAt: null,
    isTest: true,
    attemptedAt: testedAt,
    completedAt: testedAt,
  });

  return {
    delivery: mapDeliveryView(delivery),
    success: deliveryResult.success,
    statusCode: deliveryResult.status_code ?? null,
    responseTimeMs: deliveryResult.duration_ms ?? null,
    responseBody: deliveryResult.response_body ?? null,
    errorMessage: deliveryResult.error_message ?? null,
    testedAt: testedAt.toISOString(),
  };
});

export const listWebhookDeliveries = withAuth(async (
  user,
  _ctx,
  webhookId: string,
  page: number = 1,
  limit: number = DEFAULT_DELIVERY_PAGE_SIZE,
): Promise<WebhookDeliveryPage | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  const deliveries = await webhookModel.listDeliveries(user.tenant, webhookId, { page, limit });

  return {
    data: deliveries.data.map(mapDeliveryView),
    page: deliveries.page,
    limit: deliveries.limit,
    total: deliveries.total,
  } satisfies WebhookDeliveryPage;
});

export const retryWebhookDelivery = withAuth(async (
  user,
  _ctx,
  webhookId: string,
  deliveryId: string,
): Promise<{ queued: true; webhookId: string; deliveryId: string; eventId: string } | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'retry');
  if (permissionFailure) {
    return permissionFailure;
  }

  const delivery = await webhookModel.getDeliveryById(user.tenant, webhookId, deliveryId);
  if (!delivery) {
    return actionError('Delivery not found.', 'msp/profile:errors.webhooks.deliveryNotFound');
  }

  if (delivery.isTest) {
    return actionError('Test deliveries cannot be retried.', 'msp/profile:errors.webhooks.testNotRetryable');
  }

  const retry = await withMcpOwnerRefusal(() => enqueueDeliveryRetry(delivery, user.tenant));
  if (retry.refused === true) {
    return retry.error;
  }
  const enqueued = retry.value;
  if (!enqueued.queued) {
    return actionError('This delivery cannot be retried because the stored payload is invalid.', 'msp/profile:errors.webhooks.payloadInvalid');
  }

  return {
    queued: true,
    webhookId,
    deliveryId,
    eventId: enqueued.eventId,
  };
});

export const retryFailedWebhookDeliveries = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<{
  queued: number;
  skipped: number;
  totalCandidates: number;
  truncated: boolean;
} | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'retry');
  if (permissionFailure) {
    return permissionFailure;
  }

  const webhook = await webhookModel.getById(webhookId, user.tenant);
  if (!webhook) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  const retry = await withMcpOwnerRefusal(() => retryFailedDeliveriesForWebhook(user.tenant, webhookId));
  return retry.refused === true ? retry.error : retry.value;
});

export const getWebhookSummary = withAuth(async (
  user,
  _ctx,
  webhookId: string,
): Promise<WebhookSettingsView | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  const webhook = await webhookModel.getById(webhookId, user.tenant);
  if (!webhook) {
    return actionError('Webhook not found.', 'msp/profile:errors.webhooks.notFound');
  }

  const [view] = await mapWebhookViewsWithOwners(user.tenant, [webhook]);
  return view;
});

export const getWebhookStatsSnapshot = withAuth(async (
  user,
  _ctx,
  scope: WebhookListScope = 'tenant',
  ownerUserId?: string,
): Promise<{ total: number; active: number; autoDisabled: number } | WebhookActionError> => {
  const permissionFailure = await checkWebhookPermission(user, 'read');
  if (permissionFailure) {
    return permissionFailure;
  }
  return webhookModel.countByOwnerScope(user.tenant, {
    ownerScope: scope === 'mcp' ? 'mcp' : 'tenant',
    ownerUserId,
  });
});
