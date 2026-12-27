import path from 'node:path';
import crypto from 'node:crypto';

import type { Knex } from 'knex';

import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import { tenantDb, withTransaction } from '@alga-psa/db';

import { getConnection } from '@/lib/db/db';

import { assertWebhookOperationAllowed, isTenantOwnedWebhook, type WebhookOwnerKind } from './ownerGuard';

import { persistWebhookTagFilter } from './tagFilterPersistence';

const WEBHOOKS_TABLE = 'webhooks';
const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries';
const WEBHOOK_SIGNING_SECRET_PREFIX = 'webhook_signing_secret_';
const PREVIOUS_SIGNING_SECRET_SUFFIX = '_previous';
const SECRET_ROTATION_GRACE_MS = 5 * 60_000;

export type WebhookDeliveryProfileName = 'alga' | 'mcp_events';
export type WebhookPayloadMode = 'full' | 'ids_only';

/** MCP-only details of a subscription row; no secret value ever goes in here. */
export interface WebhookSubscriptionMeta {
  event_name?: string;
  arguments?: Record<string, unknown>;
  dialect?: 'spec' | 'chatgpt';
  verified_at?: string | null;
  /** While open, deliveries are also signed with the `_previous` tenant secret. */
  secret_rotation?: { previous_expires_at: string } | null;
  /** Set when repeated owner refusals paused the row. */
  access_paused_at?: string | null;
  /** Set when a paused row is resumed: auto-disable ignores failures before it. */
  failures_counted_from?: string | null;
}

export interface WebhookRecord {
  tenant: string;
  webhookId: string;
  name: string;
  url: string;
  method: string;
  eventTypes: string[];
  customHeaders: Record<string, string> | null;
  eventFilter: Record<string, unknown> | null;
  /**
   * Per-entity payload field allowlist.
   *   null                       -> full payload for every entity (default).
   *   {}                         -> same as null (no per-entity overrides).
   *   { ticket: null }           -> full payload for that entity (explicit).
   *   { ticket: [] }             -> required-only for that entity.
   *   { ticket: ["title", ...] } -> only these fields (plus required) for it.
   *
   * Entities not present in the map fall back to "full payload".
   */
  payloadFields: Record<string, string[] | null> | null;
  securityType: string;
  verifySsl: boolean;
  retryConfig: Record<string, unknown> | null;
  rateLimitPerMin: number;
  isActive: boolean;
  totalDeliveries: number;
  successfulDeliveries: number;
  failedDeliveries: number;
  lastDeliveryAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  autoDisabledAt: Date | null;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
  ownerKind?: WebhookOwnerKind;
  ownerUserId?: string | null;
  ownerConnectionId?: string | null;
  expiresAt?: Date | null;
  deliveryProfile?: WebhookDeliveryProfileName;
  payloadMode?: WebhookPayloadMode;
  subscriptionKey?: string | null;
  subscriptionMeta?: WebhookSubscriptionMeta | null;
}

interface StoredWebhookRow extends WebhookRecord {
  signingSecretVaultPath: string;
}

export interface InsertWebhookInput {
  tenant: string;
  webhookId?: string;
  name: string;
  url: string;
  method?: string;
  eventTypes: string[];
  customHeaders?: Record<string, string> | null;
  eventFilter?: Record<string, unknown> | null;
  payloadFields?: Record<string, string[] | null> | null;
  signingSecret: string;
  signingSecretVaultPath?: string;
  securityType?: string;
  verifySsl?: boolean;
  retryConfig?: Record<string, unknown> | null;
  rateLimitPerMin?: number;
  isActive?: boolean;
  createdByUserId: string;
  ownerKind?: WebhookOwnerKind;
  ownerUserId?: string | null;
  ownerConnectionId?: string | null;
  expiresAt?: Date | null;
  deliveryProfile?: WebhookDeliveryProfileName;
  payloadMode?: WebhookPayloadMode;
  subscriptionKey?: string | null;
  subscriptionMeta?: WebhookSubscriptionMeta | null;
}

export interface RenewMcpSubscriptionInput {
  tenant: string;
  webhookId: string;
  expiresAt: Date;
  signingSecret: string;
  meta: Pick<WebhookSubscriptionMeta, 'event_name' | 'arguments' | 'dialect' | 'verified_at'>;
}

export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  method?: string;
  eventTypes?: string[];
  customHeaders?: Record<string, string> | null;
  eventFilter?: Record<string, unknown> | null;
  payloadFields?: Record<string, string[] | null> | null;
  signingSecret?: string;
  signingSecretVaultPath?: string;
  securityType?: string;
  verifySsl?: boolean;
  retryConfig?: Record<string, unknown> | null;
  rateLimitPerMin?: number;
  isActive?: boolean;
  totalDeliveries?: number;
  successfulDeliveries?: number;
  failedDeliveries?: number;
  lastDeliveryAt?: Date | null;
  lastSuccessAt?: Date | null;
  lastFailureAt?: Date | null;
  autoDisabledAt?: Date | null;
}

export interface WebhookDeliveryRecord {
  tenant: string;
  deliveryId: string;
  webhookId: string;
  eventId: string;
  eventType: string;
  requestHeaders: Record<string, string> | null;
  requestBody: unknown;
  responseStatusCode: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  status: string;
  attemptNumber: number;
  durationMs: number | null;
  errorMessage: string | null;
  nextRetryAt: Date | null;
  isTest: boolean;
  attemptedAt: Date;
  completedAt: Date | null;
}

export interface RecordDeliveryInput {
  tenant: string;
  deliveryId?: string;
  webhookId: string;
  eventId: string;
  eventType: string;
  requestHeaders?: Record<string, string> | null;
  requestBody?: unknown;
  responseStatusCode?: number | null;
  responseHeaders?: Record<string, string> | null;
  responseBody?: string | null;
  status: string;
  attemptNumber?: number;
  durationMs?: number | null;
  errorMessage?: string | null;
  nextRetryAt?: Date | null;
  isTest?: boolean;
  attemptedAt?: Date;
  completedAt?: Date | null;
}

export interface UpdateWebhookStatsInput {
  tenant: string;
  webhookId: string;
  succeeded: boolean;
  deliveredAt?: Date;
}

export interface MarkAbandonedInput {
  tenant: string;
  deliveryId: string;
  errorMessage?: string | null;
  completedAt?: Date;
}

export interface ListWebhookDeliveriesOptions {
  page?: number;
  limit?: number;
}

export interface ListWebhooksPageOptions {
  page?: number;
  limit?: number;
  filters?: ListWebhooksFilters;
}

/** `mcp` is every row owned by an MCP user, agent or API key. */
export type WebhookOwnerScope = 'tenant' | 'mcp' | 'all';

export interface ListWebhooksFilters {
  /** Case-insensitive substring match on name or url. */
  search?: string;
  name?: string;
  url?: string;
  eventType?: string;
  isActive?: boolean;
  createdFrom?: Date;
  createdTo?: Date;
  updatedFrom?: Date;
  updatedTo?: Date;
  lastDeliveryFrom?: Date;
  lastDeliveryTo?: Date;
  hasFailures?: boolean;
  /** Omit, like `all`, for every row. */
  ownerScope?: WebhookOwnerScope;
  ownerKind?: WebhookOwnerKind;
  ownerUserId?: string;
}

export interface CountDeliveriesOptions {
  /** Omit to count across every webhook of the tenant. */
  webhookId?: string;
  status?: string;
  /** Inclusive bounds on attempted_at. */
  attemptedFrom?: Date;
  attemptedTo?: Date;
  /** Only without `webhookId`. Omit, like `all`, to count for every row. */
  ownerScope?: WebhookOwnerScope;
}

export interface ListRetryableDeliveriesOptions {
  /** Lower bound on attempted_at; omit to consider the whole retention window. */
  since?: Date;
  limit: number;
}

/**
 * `retrying` rows are still inside the automatic backoff schedule and
 * `pending`/`delivered` rows have nothing to retry, so only terminal failures
 * and deliveries given up while waiting are retry candidates.
 */
const RETRYABLE_DELIVERY_STATUSES = ['failed', 'abandoned', 'wait_expired'] as const;

function mapWebhookRow(row: any): WebhookRecord {
  return {
    tenant: row.tenant,
    webhookId: row.webhook_id,
    name: row.name,
    url: row.url,
    method: row.method,
    eventTypes: row.event_types ?? [],
    customHeaders: row.custom_headers ?? null,
    eventFilter: row.event_filter ?? null,
    payloadFields: row.payload_fields ?? null,
    securityType: row.security_type,
    verifySsl: row.verify_ssl,
    retryConfig: row.retry_config ?? null,
    rateLimitPerMin: row.rate_limit_per_min,
    isActive: row.is_active,
    totalDeliveries: row.total_deliveries,
    successfulDeliveries: row.successful_deliveries,
    failedDeliveries: row.failed_deliveries,
    lastDeliveryAt: row.last_delivery_at ?? null,
    lastSuccessAt: row.last_success_at ?? null,
    lastFailureAt: row.last_failure_at ?? null,
    autoDisabledAt: row.auto_disabled_at ?? null,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerKind: row.owner_kind ?? 'tenant',
    ownerUserId: row.owner_user_id ?? null,
    ownerConnectionId: row.owner_connection_id ?? null,
    expiresAt: row.expires_at ?? null,
    deliveryProfile: row.delivery_profile ?? 'alga',
    payloadMode: row.payload_mode ?? 'full',
    subscriptionKey: row.subscription_key ?? null,
    subscriptionMeta: row.subscription_meta ?? null,
  };
}

function mapStoredWebhookRow(row: any): StoredWebhookRow {
  return {
    ...mapWebhookRow(row),
    signingSecretVaultPath: row.signing_secret_vault_path,
  };
}

function mapDeliveryRow(row: any): WebhookDeliveryRecord {
  return {
    tenant: row.tenant,
    deliveryId: row.delivery_id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type,
    requestHeaders: row.request_headers ?? null,
    requestBody: row.request_body ?? null,
    responseStatusCode: row.response_status_code ?? null,
    responseHeaders: row.response_headers ?? null,
    responseBody: row.response_body ?? null,
    status: row.status,
    attemptNumber: row.attempt_number,
    durationMs: row.duration_ms ?? null,
    errorMessage: row.error_message ?? null,
    nextRetryAt: row.next_retry_at ?? null,
    isTest: row.is_test,
    attemptedAt: row.attempted_at,
    completedAt: row.completed_at ?? null,
  };
}

function buildWebhookUpdatePayload(input: UpdateWebhookInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {};

  if (input.name !== undefined) payload.name = input.name;
  if (input.url !== undefined) payload.url = input.url;
  if (input.method !== undefined) payload.method = input.method;
  if (input.eventTypes !== undefined) {
    payload.event_types = input.eventTypes;
    payload.legacy_inert_event_types = [];
  }
  if (input.customHeaders !== undefined) payload.custom_headers = input.customHeaders;
  if (input.eventFilter !== undefined) payload.event_filter = input.eventFilter;
  if (input.payloadFields !== undefined) payload.payload_fields = input.payloadFields;
  if (input.securityType !== undefined) payload.security_type = input.securityType;
  if (input.verifySsl !== undefined) payload.verify_ssl = input.verifySsl;
  if (input.retryConfig !== undefined) payload.retry_config = input.retryConfig;
  if (input.rateLimitPerMin !== undefined) payload.rate_limit_per_min = input.rateLimitPerMin;
  if (input.isActive !== undefined) payload.is_active = input.isActive;
  if (input.totalDeliveries !== undefined) payload.total_deliveries = input.totalDeliveries;
  if (input.successfulDeliveries !== undefined) payload.successful_deliveries = input.successfulDeliveries;
  if (input.failedDeliveries !== undefined) payload.failed_deliveries = input.failedDeliveries;
  if (input.lastDeliveryAt !== undefined) payload.last_delivery_at = input.lastDeliveryAt;
  if (input.lastSuccessAt !== undefined) payload.last_success_at = input.lastSuccessAt;
  if (input.lastFailureAt !== undefined) payload.last_failure_at = input.lastFailureAt;
  if (input.autoDisabledAt !== undefined) payload.auto_disabled_at = input.autoDisabledAt;

  return payload;
}

export function buildWebhookSigningSecretName(webhookId: string): string {
  return `${WEBHOOK_SIGNING_SECRET_PREFIX}${webhookId}`;
}

export function buildWebhookSigningSecretVaultPath(
  tenant: string,
  secretName: string,
): string {
  return `tenant/${tenant}/${secretName}`;
}

export function getSigningSecretNameFromVaultPath(vaultPath: string): string {
  return path.posix.basename(vaultPath);
}

/** Tenant secret holding the outgoing secret during a rotation grace window. */
export function getPreviousSigningSecretName(vaultPath: string): string {
  return `${getSigningSecretNameFromVaultPath(vaultPath)}${PREVIOUS_SIGNING_SECRET_SUFFIX}`;
}

async function getStoredWebhook(
  webhookId: string,
  tenant: string,
  trx?: Knex.Transaction,
): Promise<StoredWebhookRow | null> {
  const knex = trx ?? await getConnection(tenant);
  const row = await tenantDb(knex, tenant).table(WEBHOOKS_TABLE)
    .where({
      webhook_id: webhookId,
    })
    .first();

  return row ? mapStoredWebhookRow(row) : null;
}

async function setSigningSecret(
  tenant: string,
  vaultPath: string,
  secret: string,
): Promise<void> {
  const secretProvider = await getSecretProviderInstance();
  await secretProvider.setTenantSecret(
    tenant,
    getSigningSecretNameFromVaultPath(vaultPath),
    secret,
  );
}

async function deleteSigningSecret(tenant: string, vaultPath: string): Promise<void> {
  const secretProvider = await getSecretProviderInstance();
  await secretProvider.deleteTenantSecret(
    tenant,
    getSigningSecretNameFromVaultPath(vaultPath),
  );
}

async function getById(webhookId: string, tenant: string): Promise<WebhookRecord | null> {
  const stored = await getStoredWebhook(webhookId, tenant);
  if (!stored) {
    return null;
  }

  const { signingSecretVaultPath: _signingSecretVaultPath, ...webhook } = stored;
  return webhook;
}

async function listForEventType(
  tenant: string,
  eventType: string,
): Promise<WebhookRecord[]> {
  const knex = await getConnection(tenant);
  const rows = await tenantDb(knex, tenant).table(WEBHOOKS_TABLE)
    .where({
      is_active: true,
    })
    .whereRaw('? = ANY(event_types)', [eventType])
    .whereRaw('NOT (? = ANY(legacy_inert_event_types))', [eventType])
    .whereRaw('(expires_at IS NULL OR expires_at > ?)', [new Date()])
    .orderBy('created_at', 'asc');

  return rows.map(mapWebhookRow);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** The one predicate behind every filtered listing. No filter means every row, MCP-owned ones included. */
function filteredWebhooks(db: ReturnType<typeof tenantDb>, filters: ListWebhooksFilters) {
  const query = db.table(WEBHOOKS_TABLE);

  if (filters.search) {
    const pattern = `%${escapeLike(filters.search)}%`;
    query.where((qb) => {
      qb.whereILike('name', pattern).orWhereILike('url', pattern);
    });
  }
  if (filters.name) query.whereILike('name', `%${escapeLike(filters.name)}%`);
  if (filters.url) query.whereILike('url', `%${escapeLike(filters.url)}%`);
  if (filters.eventType) query.whereRaw('? = ANY(event_types)', [filters.eventType]);
  if (filters.isActive !== undefined) query.where('is_active', filters.isActive);
  if (filters.createdFrom) query.where('created_at', '>=', filters.createdFrom);
  if (filters.createdTo) query.where('created_at', '<=', filters.createdTo);
  if (filters.updatedFrom) query.where('updated_at', '>=', filters.updatedFrom);
  if (filters.updatedTo) query.where('updated_at', '<=', filters.updatedTo);
  if (filters.lastDeliveryFrom) query.where('last_delivery_at', '>=', filters.lastDeliveryFrom);
  if (filters.lastDeliveryTo) query.where('last_delivery_at', '<=', filters.lastDeliveryTo);
  if (filters.hasFailures !== undefined) {
    query.where('failed_deliveries', filters.hasFailures ? '>' : '=', 0);
  }
  if (filters.ownerScope === 'tenant') query.where('owner_kind', 'tenant');
  if (filters.ownerScope === 'mcp') query.whereNot('owner_kind', 'tenant');
  if (filters.ownerKind) query.where('owner_kind', filters.ownerKind);
  if (filters.ownerUserId) query.where('owner_user_id', filters.ownerUserId);

  return query;
}

async function listByTenant(tenant: string, filters: ListWebhooksFilters = {}): Promise<WebhookRecord[]> {
  const knex = await getConnection(tenant);
  const rows = await filteredWebhooks(tenantDb(knex, tenant), filters)
    .orderBy('created_at', 'desc');

  return rows.map(mapWebhookRow);
}

/** `active` leaves out expired subscriptions: they stay stored for a while but receive nothing. */
async function countByOwnerScope(
  tenant: string,
  filters: Pick<ListWebhooksFilters, 'ownerScope' | 'ownerUserId'>,
): Promise<{ total: number; active: number; autoDisabled: number }> {
  const knex = await getConnection(tenant);
  const totals: any = await filteredWebhooks(tenantDb(knex, tenant), filters)
    .select(
      knex.raw('count(*)::int as total'),
      knex.raw(
        'sum(case when is_active and (expires_at is null or expires_at > ?) then 1 else 0 end)::int as active',
        [new Date()],
      ),
      knex.raw('sum(case when auto_disabled_at is not null then 1 else 0 end)::int as auto_disabled'),
    )
    .first();

  return {
    total: Number(totals?.total ?? 0),
    active: Number(totals?.active ?? 0),
    autoDisabled: Number(totals?.auto_disabled ?? 0),
  };
}

/**
 * Tenant-scoped, filtered, paginated listing. Filtering and counting share one
 * predicate so `total` always matches the rows that page through.
 */
async function listPage(
  tenant: string,
  options: ListWebhooksPageOptions = {},
): Promise<{
  data: WebhookRecord[];
  page: number;
  limit: number;
  total: number;
}> {
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const offset = (page - 1) * limit;
  const filters = options.filters ?? {};
  const knex = await getConnection(tenant);
  const db = tenantDb(knex, tenant);

  const filtered = () => filteredWebhooks(db, filters);

  const [rows, totalRow] = await Promise.all([
    filtered().orderBy('created_at', 'desc').orderBy('webhook_id', 'asc').limit(limit).offset(offset),
    filtered().count<{ count: string }[]>({ count: '*' }).first(),
  ]);

  return {
    data: rows.map(mapWebhookRow),
    page,
    limit,
    total: Number(totalRow?.count ?? 0),
  };
}

/** With `trx` the row joins the caller's transaction. */
async function insert(input: InsertWebhookInput, trx?: Knex.Transaction): Promise<WebhookRecord> {
  if (input.ownerKind && input.ownerKind !== 'tenant' && !input.ownerUserId) {
    throw new Error('An MCP-owned webhook requires ownerUserId');
  }
  if (input.deliveryProfile === 'mcp_events' && !input.subscriptionKey) {
    throw new Error('An mcp_events webhook requires subscriptionKey');
  }

  const webhookId = input.webhookId ?? crypto.randomUUID();
  const signingSecretVaultPath =
    input.signingSecretVaultPath ??
    buildWebhookSigningSecretVaultPath(
      input.tenant,
      buildWebhookSigningSecretName(webhookId),
    );

  await setSigningSecret(input.tenant, signingSecretVaultPath, input.signingSecret);

  const knex = trx ?? await getConnection(input.tenant);

  try {
    const write = async (connection: Knex, eventFilter: Record<string, unknown> | null) => {
      const [row] = await tenantDb(connection, input.tenant).table(WEBHOOKS_TABLE)
        .insert({
          tenant: input.tenant,
          webhook_id: webhookId,
          name: input.name,
          url: input.url,
          method: input.method ?? 'POST',
          event_types: input.eventTypes,
          custom_headers: input.customHeaders ?? null,
          event_filter: eventFilter,
          payload_fields: input.payloadFields ?? null,
          signing_secret_vault_path: signingSecretVaultPath,
          security_type: input.securityType ?? 'hmac_signature',
          verify_ssl: input.verifySsl ?? true,
          retry_config: input.retryConfig ?? null,
          rate_limit_per_min: input.rateLimitPerMin ?? 100,
          is_active: input.isActive ?? true,
          created_by_user_id: input.createdByUserId,
          owner_kind: input.ownerKind ?? 'tenant',
          owner_user_id: input.ownerUserId ?? null,
          owner_connection_id: input.ownerConnectionId ?? null,
          expires_at: input.expiresAt ?? null,
          delivery_profile: input.deliveryProfile ?? 'alga',
          payload_mode: input.payloadMode ?? 'full',
          subscription_key: input.subscriptionKey ?? null,
          subscription_meta: input.subscriptionMeta ?? null,
          created_at: knex.fn.now(),
          updated_at: knex.fn.now(),
        })
        .returning('*');

      return mapWebhookRow(row);
    };
    if (!Array.isArray(input.eventFilter?.tags) || !input.eventFilter.tags.length) {
      return await write(knex, input.eventFilter ?? null);
    }
    return await withTransaction(knex, async (transaction) => {
      const filter = await persistWebhookTagFilter(
        transaction, input.tenant, webhookId, input.eventTypes, input.eventFilter ?? null, null, input.createdByUserId,
      );
      return write(transaction, filter);
    });
  } catch (error) {
    await deleteSigningSecret(input.tenant, signingSecretVaultPath).catch((secretError) => {
      logger.warn('[webhookModel] Failed to roll back signing secret after insert failure', {
        tenant: input.tenant,
        webhookId,
        signingSecretVaultPath,
        secretError,
      });
    });
    throw error;
  }
}

/** Old failures stay in the log for weeks; without this mark the next one would pause a resumed row again. */
function failuresCountedFrom(resumedAt: Date): string {
  return JSON.stringify({ failures_counted_from: resumedAt.toISOString() } satisfies WebhookSubscriptionMeta);
}

async function update(
  webhookId: string,
  tenant: string,
  input: UpdateWebhookInput,
): Promise<WebhookRecord | null> {
  const existing = await getStoredWebhook(webhookId, tenant);
  if (!existing) {
    return null;
  }

  // Must run before the secret write below.
  const changesOnlyActiveFlag = Object.entries(input).every(
    ([key, value]) => value === undefined || key === 'isActive',
  );
  assertWebhookOperationAllowed(existing, changesOnlyActiveFlag ? 'set_active' : 'update');

  let nextVaultPath = existing.signingSecretVaultPath;
  const shouldWriteSecret = input.signingSecret !== undefined;

  if (input.signingSecretVaultPath !== undefined) {
    nextVaultPath = input.signingSecretVaultPath;
  }

  if (shouldWriteSecret) {
    await setSigningSecret(tenant, nextVaultPath, input.signingSecret!);
  }

  const updatePayload = buildWebhookUpdatePayload(input);
  if (input.signingSecretVaultPath !== undefined) {
    updatePayload.signing_secret_vault_path = input.signingSecretVaultPath;
  }
  const now = new Date();
  updatePayload.updated_at = now;

  const knex = await getConnection(tenant);
  // A person's pause or resume ends the automatic one, so a later renewal cannot lift a manual pause.
  if (input.isActive !== undefined && !isTenantOwnedWebhook(existing)) {
    updatePayload.auto_disabled_at = null;
    if (input.isActive) {
      updatePayload.subscription_meta = knex.raw(
        `COALESCE(subscription_meta, '{}'::jsonb) || CASE WHEN is_active THEN '{}'::jsonb ELSE ?::jsonb END`,
        [failuresCountedFrom(now)],
      );
    }
  }

  try {
    const write = (connection: Knex) => tenantDb(connection, tenant).table(WEBHOOKS_TABLE)
      .where({ webhook_id: webhookId }).update(updatePayload).returning('*');
    const changesFilter = input.eventFilter !== undefined || input.eventTypes !== undefined;
    const [row] = changesFilter ? await withTransaction(knex, async (trx) => {
      const current = await tenantDb(trx, tenant).table(WEBHOOKS_TABLE)
        .where({ webhook_id: webhookId }).forUpdate().first('event_filter', 'event_types', 'created_by_user_id');
      if (!current) return [];
      if (current.event_filter?.tags?.length || input.eventFilter?.tags) {
        updatePayload.event_filter = await persistWebhookTagFilter(
          trx, tenant, webhookId, input.eventTypes ?? current.event_types,
          input.eventFilter === undefined ? current.event_filter : input.eventFilter,
          current.event_filter, current.created_by_user_id,
        );
      }
      return write(trx);
    }) : await write(knex);

    if (
      shouldWriteSecret &&
      existing.signingSecretVaultPath !== nextVaultPath
    ) {
      await deleteSigningSecret(tenant, existing.signingSecretVaultPath).catch((secretError) => {
        logger.warn('[webhookModel] Failed to delete superseded signing secret', {
          tenant,
          webhookId,
          signingSecretVaultPath: existing.signingSecretVaultPath,
          secretError,
        });
      });
    }

    return row ? mapWebhookRow(row) : null;
  } catch (error) {
    if (shouldWriteSecret && existing.signingSecretVaultPath !== nextVaultPath) {
      await deleteSigningSecret(tenant, nextVaultPath).catch((secretError) => {
        logger.warn('[webhookModel] Failed to clean up new signing secret after update failure', {
          tenant,
          webhookId,
          signingSecretVaultPath: nextVaultPath,
          secretError,
        });
      });
    }
    throw error;
  }
}

/**
 * The owner's renewal of an MCP subscription: expiry, secret and subscription details only. `update`
 * refuses all of these on an MCP-owned row. Lifts the automatic pause after failed deliveries, never
 * another one. A replaced secret keeps signing next to the new one for a short grace window.
 */
async function renewMcpSubscription(
  input: RenewMcpSubscriptionInput,
  trx?: Knex.Transaction,
): Promise<WebhookRecord | null> {
  const { tenant, webhookId } = input;
  const existing = await getStoredWebhook(webhookId, tenant, trx);
  if (!existing) {
    return null;
  }
  if (isTenantOwnedWebhook(existing)) {
    throw new Error('Only an MCP-owned webhook can be renewed');
  }

  const now = new Date();
  const secretProvider = await getSecretProviderInstance();
  const currentSecret = await secretProvider.getTenantSecret(
    tenant,
    getSigningSecretNameFromVaultPath(existing.signingSecretVaultPath),
  );
  const rotates = Boolean(currentSecret) && currentSecret !== input.signingSecret;

  let secretRotation = existing.subscriptionMeta?.secret_rotation ?? null;
  if (rotates) {
    await secretProvider.setTenantSecret(
      tenant,
      getPreviousSigningSecretName(existing.signingSecretVaultPath),
      currentSecret!,
    );
    secretRotation = { previous_expires_at: new Date(now.getTime() + SECRET_ROTATION_GRACE_MS).toISOString() };
  } else if (secretRotation && !(new Date(secretRotation.previous_expires_at) > now)) {
    secretRotation = null;
  }

  const knex = trx ?? await getConnection(tenant);
  const [row] = await tenantDb(knex, tenant).table(WEBHOOKS_TABLE)
    .where({ webhook_id: webhookId })
    .update({
      expires_at: input.expiresAt,
      // Merged in SQL: a delivery may be writing its own key at the same time.
      subscription_meta: knex.raw(
        `COALESCE(subscription_meta, '{}'::jsonb) || ?::jsonb
          || CASE WHEN auto_disabled_at IS NULL THEN '{}'::jsonb ELSE ?::jsonb END`,
        [JSON.stringify({ ...input.meta, secret_rotation: secretRotation }), failuresCountedFrom(now)],
      ),
      is_active: knex.raw('is_active OR auto_disabled_at IS NOT NULL'),
      auto_disabled_at: null,
      updated_at: now,
    })
    .returning('*');

  if (row && currentSecret !== input.signingSecret) {
    await setSigningSecret(tenant, existing.signingSecretVaultPath, input.signingSecret);
  }
  return row ? mapWebhookRow(row) : null;
}

async function deleteWebhook(
  webhookId: string,
  tenant: string,
  trx?: Knex.Transaction,
): Promise<WebhookRecord | null> {
  const existing = await getStoredWebhook(webhookId, tenant, trx);
  if (!existing) {
    return null;
  }

  const knex = trx ?? await getConnection(tenant);
  const deleted = await withTransaction(knex, async (transaction) => {
    const [row] = await tenantDb(transaction, tenant).table(WEBHOOKS_TABLE)
      .where({ webhook_id: webhookId }).del().returning('event_filter');
    if (row?.event_filter?.tags?.length) {
      await persistWebhookTagFilter(transaction, tenant, webhookId, [], null, row.event_filter);
    }
    return Boolean(row);
  });
  if (!deleted) return null;

  await deleteSigningSecret(tenant, existing.signingSecretVaultPath).catch((secretError) => {
    logger.warn('[webhookModel] Failed to delete signing secret after webhook deletion', {
      tenant,
      webhookId,
      signingSecretVaultPath: existing.signingSecretVaultPath,
      secretError,
    });
  });
  // Only MCP subscriptions can hold a rotated-out secret.
  if (existing.deliveryProfile === 'mcp_events') {
    const secretProvider = await getSecretProviderInstance();
    await secretProvider
      .deleteTenantSecret(tenant, getPreviousSigningSecretName(existing.signingSecretVaultPath))
      .catch((secretError) => {
        logger.warn('[webhookModel] Failed to delete previous signing secret after webhook deletion', {
          tenant,
          webhookId,
          secretError,
        });
      });
  }

  const { signingSecretVaultPath: _signingSecretVaultPath, ...webhook } = existing;
  return webhook;
}

async function recordDelivery(
  input: RecordDeliveryInput,
): Promise<WebhookDeliveryRecord> {
  const knex = await getConnection(input.tenant);
  const [row] = await tenantDb(knex, input.tenant).table(WEBHOOK_DELIVERIES_TABLE)
    .insert({
      tenant: input.tenant,
      delivery_id: input.deliveryId ?? crypto.randomUUID(),
      webhook_id: input.webhookId,
      event_id: input.eventId,
      event_type: input.eventType,
      request_headers: input.requestHeaders ?? null,
      request_body: input.requestBody ?? null,
      response_status_code: input.responseStatusCode ?? null,
      response_headers: input.responseHeaders ?? null,
      response_body: input.responseBody ?? null,
      status: input.status,
      attempt_number: input.attemptNumber ?? 1,
      duration_ms: input.durationMs ?? null,
      error_message: input.errorMessage ?? null,
      next_retry_at: input.nextRetryAt ?? null,
      is_test: input.isTest ?? false,
      attempted_at: input.attemptedAt ?? knex.fn.now(),
      completed_at: input.completedAt ?? null,
    })
    .returning('*');

  return mapDeliveryRow(row);
}

async function getDeliveryById(
  tenant: string,
  webhookId: string,
  deliveryId: string,
): Promise<WebhookDeliveryRecord | null> {
  const knex = await getConnection(tenant);
  const row = await tenantDb(knex, tenant).table(WEBHOOK_DELIVERIES_TABLE)
    .where({
      webhook_id: webhookId,
      delivery_id: deliveryId,
    })
    .first();

  return row ? mapDeliveryRow(row) : null;
}

async function listDeliveries(
  tenant: string,
  webhookId: string,
  options: ListWebhookDeliveriesOptions = {},
): Promise<{
  data: WebhookDeliveryRecord[];
  page: number;
  limit: number;
  total: number;
}> {
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.max(1, Math.min(options.limit ?? 10, 100));
  const offset = (page - 1) * limit;
  const knex = await getConnection(tenant);
  const db = tenantDb(knex, tenant);

  const [rows, totalRow] = await Promise.all([
    db.table(WEBHOOK_DELIVERIES_TABLE)
      .where({
        webhook_id: webhookId,
      })
      .orderBy('attempted_at', 'desc')
      .limit(limit)
      .offset(offset),
    db.table(WEBHOOK_DELIVERIES_TABLE)
      .where({
        webhook_id: webhookId,
      })
      .count<{ count: string }[]>({ count: '*' })
      .first(),
  ]);

  return {
    data: rows.map(mapDeliveryRow),
    page,
    limit,
    total: Number(totalRow?.count ?? 0),
  };
}

async function countDeliveries(
  tenant: string,
  options: CountDeliveriesOptions = {},
): Promise<number> {
  const knex = await getConnection(tenant);
  const db = tenantDb(knex, tenant);
  const query = db.table(WEBHOOK_DELIVERIES_TABLE);

  if (options.webhookId) {
    query.where('webhook_id', options.webhookId);
  } else if (options.ownerScope === 'tenant' || options.ownerScope === 'mcp') {
    // Read apart instead of joined, which also suits Citus; a tenant has a few hundred of these at most.
    const mcpWebhookIds: string[] = await filteredWebhooks(db, { ownerScope: 'mcp' }).pluck('webhook_id');
    if (options.ownerScope === 'mcp') query.whereIn('webhook_id', mcpWebhookIds);
    else query.whereNotIn('webhook_id', mcpWebhookIds);
  }
  if (options.status) query.where('status', options.status);
  if (options.attemptedFrom) query.where('attempted_at', '>=', options.attemptedFrom);
  if (options.attemptedTo) query.where('attempted_at', '<=', options.attemptedTo);

  const row = await query.count<{ count: string }[]>({ count: '*' }).first();
  return Number(row?.count ?? 0);
}

async function listRetryableDeliveries(
  tenant: string,
  webhookId: string,
  options: ListRetryableDeliveriesOptions,
): Promise<{
  data: WebhookDeliveryRecord[];
  totalCandidates: number;
}> {
  const limit = Math.max(1, options.limit);
  const knex = await getConnection(tenant);
  const db = tenantDb(knex, tenant);

  const candidateQuery = () => {
    const query = db.table(WEBHOOK_DELIVERIES_TABLE)
      .where({
        webhook_id: webhookId,
        is_test: false,
      })
      .whereIn('status', [...RETRYABLE_DELIVERY_STATUSES]);

    if (options.since) {
      query.where('attempted_at', '>=', options.since);
    }

    return query;
  };

  const [rows, totalRow] = await Promise.all([
    candidateQuery()
      .orderBy('attempted_at', 'asc')
      .limit(limit),
    candidateQuery()
      .count<{ count: string }[]>({ count: '*' })
      .first(),
  ]);

  return {
    data: rows.map(mapDeliveryRow),
    totalCandidates: Number(totalRow?.count ?? 0),
  };
}

async function updateStats(
  input: UpdateWebhookStatsInput,
): Promise<WebhookRecord | null> {
  const deliveredAt = input.deliveredAt ?? new Date();
  const knex = await getConnection(input.tenant);
  const payload: Record<string, unknown> = {
    total_deliveries: knex.raw('?? + 1', ['total_deliveries']),
    last_delivery_at: deliveredAt,
    updated_at: knex.fn.now(),
  };

  if (input.succeeded) {
    payload.successful_deliveries = knex.raw('?? + 1', ['successful_deliveries']);
    payload.last_success_at = deliveredAt;
  } else {
    payload.failed_deliveries = knex.raw('?? + 1', ['failed_deliveries']);
    payload.last_failure_at = deliveredAt;
  }

  const [row] = await tenantDb(knex, input.tenant).table(WEBHOOKS_TABLE)
    .where({
      webhook_id: input.webhookId,
    })
    .update(payload)
    .returning('*');

  return row ? mapWebhookRow(row) : null;
}

async function markAbandoned(
  input: MarkAbandonedInput,
): Promise<WebhookDeliveryRecord | null> {
  const knex = await getConnection(input.tenant);
  const [row] = await tenantDb(knex, input.tenant).table(WEBHOOK_DELIVERIES_TABLE)
    .where({
      delivery_id: input.deliveryId,
    })
    .update({
      status: 'abandoned',
      error_message: input.errorMessage ?? null,
      next_retry_at: null,
      completed_at: input.completedAt ?? knex.fn.now(),
    })
    .returning('*');

  return row ? mapDeliveryRow(row) : null;
}

async function getSigningSecret(
  webhookId: string,
  tenant: string,
): Promise<string | null> {
  const stored = await getStoredWebhook(webhookId, tenant);
  if (!stored) {
    return null;
  }

  const secretProvider = await getSecretProviderInstance();
  const secret = await secretProvider.getTenantSecret(
    tenant,
    getSigningSecretNameFromVaultPath(stored.signingSecretVaultPath),
  );

  return secret ?? null;
}

/** Secrets to sign with, current first; the previous one only while its grace window is open. */
async function getSigningSecrets(
  webhookId: string,
  tenant: string,
  now: Date = new Date(),
): Promise<string[]> {
  const stored = await getStoredWebhook(webhookId, tenant);
  if (!stored) {
    return [];
  }

  const secretProvider = await getSecretProviderInstance();
  const current = await secretProvider.getTenantSecret(
    tenant,
    getSigningSecretNameFromVaultPath(stored.signingSecretVaultPath),
  );
  if (!current) {
    return [];
  }

  const graceEndsAt = stored.subscriptionMeta?.secret_rotation?.previous_expires_at;
  if (!graceEndsAt || !(new Date(graceEndsAt) > now)) {
    return [current];
  }

  const previous = await secretProvider.getTenantSecret(
    tenant,
    getPreviousSigningSecretName(stored.signingSecretVaultPath),
  );
  return previous ? [current, previous] : [current];
}

export const webhookModel = {
  getById,
  listForEventType,
  listByTenant,
  listPage,
  countByOwnerScope,
  insert,
  update,
  renewMcpSubscription,
  delete: deleteWebhook,
  recordDelivery,
  getDeliveryById,
  listDeliveries,
  countDeliveries,
  listRetryableDeliveries,
  updateStats,
  markAbandoned,
  getSigningSecret,
  getSigningSecrets,
};
