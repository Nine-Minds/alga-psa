'use server';

import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { orderedQuotePermissions } from '@alga-psa/billing/services';
import { createTenantKnex, getUserWithRoles, resolveEffectiveTimeZone, tenantDb, withTransaction } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import { TierAccessError } from '@alga-psa/licensing';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { getWebhookBaseUrl } from '@alga-psa/integrations/utils/email/webhookHelpers';
import { opportunityLossReasonSchema } from '@alga-psa/opportunities/schemas';
import { visibleOrderIds } from '../../integrations/salesbuildr/orderScope';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import {
  SALESBUILDR_API_KEY_SECRET,
  SALESBUILDR_SYNC_JOB,
  SALESBUILDR_WEBHOOK_EVENTS,
  SALESBUILDR_WEBHOOK_HEADER,
  SALESBUILDR_WEBHOOK_PATH,
  SALESBUILDR_WEBHOOK_SECRET,
  SalesbuildrError,
  normalizeSalesbuildrHost,
  validateSalesbuildrApiKey,
  type SalesbuildrEntity,
  type SalesbuildrErrorCode,
  type SalesbuildrLastResults,
  type SalesbuildrSettings,
} from '@alga-psa/ee-salesbuildr/lib/contracts';
import {
  confirmSingleMatches,
  decideRecord,
  getOpportunityConflict,
  listRecords,
  resolveOpportunityConflict,
  settingsChoices,
  validateSettings,
  RECORD_FILTERS,
  type OpportunityConflictView,
  type SalesbuildrRecordRow,
  type SettingsChoices,
} from '@alga-psa/ee-salesbuildr/lib/admin';
import { buildSalesbuildrClient, getSalesbuildrApiKey } from '@alga-psa/ee-salesbuildr/lib/connection';
import { ignoreInbound, listOrders, orderSummary, retryInbound, retryStuckOpportunities, seenStages, stuckOpportunities, type OrderSummary, type SalesbuildrOrderRow } from '@alga-psa/ee-salesbuildr/lib/inbound';
import { countLinks, linkQuery, type LinkCounts, type LinkScope } from '@alga-psa/ee-salesbuildr/lib/links';
import { reduceOpportunity } from '@alga-psa/ee-salesbuildr/lib/opportunityReconcile';
import {
  activateSalesbuildr,
  clearSalesbuildrWebhookState,
  completeSalesbuildrSetup,
  deactivateSalesbuildr,
  getSalesbuildrIntegration,
  isRunLive,
  saveSalesbuildrConnection,
  saveSalesbuildrSettings,
  type SalesbuildrIntegration,
  type SalesbuildrSyncStatus,
} from '@alga-psa/ee-salesbuildr/lib/repository';

/** The screen translates the code; `detail` is Salesbuildr's own short reason. */
export type SalesbuildrActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: SalesbuildrErrorCode; detail?: string };

interface ActionContext {
  user: IUserWithRoles;
  tenant: string;
  knex: Knex;
}

/** How long an admin's click may wait on Salesbuildr. */
const INTERACTIVE_DEADLINE_MS = 20_000;

/**
 * Internal users only, then tier, then `system_settings`. The user-type check
 * comes first because a client portal administrator can hold permissions of the
 * same name. Salesbuildr's errors reach the screen as a code and a short,
 * already scrubbed reason.
 */
function action<A extends unknown[], R>(permission: 'read' | 'update', handler: (context: ActionContext, ...args: A) => Promise<R>) {
  return withAuth(async (user, { tenant }, ...args: A): Promise<SalesbuildrActionResult<R>> => {
    if (user.user_type !== 'internal') return { success: false, error: 'forbidden' };
    try {
      await assertTierAccess(TIER_FEATURES.INTEGRATIONS);
      if (!await hasPermission(user, 'system_settings', permission)) return { success: false, error: 'forbidden' };
      const { knex } = await createTenantKnex(tenant);
      return { success: true, data: await handler({ user, tenant, knex }, ...args) };
    } catch (error) {
      if (error instanceof TierAccessError) return { success: false, error: 'tier' };
      if (error instanceof SalesbuildrError) {
        return { success: false, error: error.code, ...(error.vendorDetail ? { detail: error.vendorDetail } : {}) };
      }
      logger.error('[salesbuildr] action failed', { tenant, error: error instanceof Error ? error.message : String(error) });
      return { success: false, error: 'internal' };
    }
  });
}

async function requireIntegration(knex: Knex, tenant: string): Promise<SalesbuildrIntegration> {
  const integration = await getSalesbuildrIntegration(knex, tenant);
  if (!integration) throw new SalesbuildrError('not_configured', 'Salesbuildr is not configured.');
  return integration;
}

async function requireActive(knex: Knex, tenant: string): Promise<SalesbuildrIntegration> {
  const integration = await requireIntegration(knex, tenant);
  if (!integration.is_active) throw new SalesbuildrError('inactive', 'Test the Salesbuildr connection first.');
  return integration;
}

async function requireRead(user: IUserWithRoles, resource: string): Promise<void> {
  if (!await hasPermission(user, resource, 'read')) throw new SalesbuildrError('forbidden', 'Permission denied.');
}

/** Converge the schedule now; the maintenance tick repeats it if this fails. */
async function convergeSchedule(tenant: string): Promise<void> {
  try {
    const { reconcileSalesbuildrSchedules } = await import('@alga-psa/ee-salesbuildr/lib/schedule');
    const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
    await reconcileSalesbuildrSchedules(await initializeJobRunner(), tenant);
  } catch (error) {
    logger.warn('[salesbuildr] schedule not converged yet', { tenant, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Queue one run for the Temporal worker; nothing is synced in this process. */
async function queueSync(integration: SalesbuildrIntegration, trigger: 'manual' | 'setup' | 'retry'): Promise<void> {
  const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
  const runner = await initializeJobRunner();
  await runner.scheduleJob(SALESBUILDR_SYNC_JOB, { tenantId: integration.tenant, integrationId: integration.integration_id, trigger });
}

/**
 * The run that follows a connection test, the end of setup or a decision. What the admin
 * asked for is already saved, so a job runner that is briefly away must not be
 * reported as a failure: the schedule starts the same run within its interval.
 */
async function queueFollowUp(integration: SalesbuildrIntegration, trigger: 'setup' | 'retry' = 'setup'): Promise<void> {
  try {
    await queueSync(integration, trigger);
  } catch (error) {
    logger.warn('[salesbuildr] run not queued; the schedule will start it', {
      tenant: integration.tenant, error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ── Connection ────────────────────────────────────────────────────────────

export interface SalesbuildrWebhookStatus {
  /** A secret exists, so deliveries can be accepted. */
  enabled: boolean;
  url: string;
  header: string;
  events: string[];
  lastReceivedAt: string | null;
  lastEvent: string | null;
  /** Last delivery with a wrong or missing secret. */
  lastRefusedAt: string | null;
}

/** Who a feature writes AlgaPSA records as. Not `usable`: inactive, or no longer allowed to; saving again takes it over. */
export interface SalesbuildrFeatureUser {
  name: string | null;
  usable: boolean;
}

export interface SalesbuildrStatus {
  configured: boolean;
  host: string | null;
  hasApiKey: boolean;
  isActive: boolean;
  setupCompleted: boolean;
  running: boolean;
  syncStatus: SalesbuildrSyncStatus;
  syncError: SalesbuildrErrorCode | null;
  lastSyncAt: string | null;
  results: SalesbuildrLastResults;
  counts: LinkCounts | null;
  settings: SalesbuildrSettings | null;
  choices: SettingsChoices;
  webhook: SalesbuildrWebhookStatus;
  /** Null when the user may not see quotes, or nothing is configured. */
  orders: OrderSummary | null;
  /** Null while the feature is off. */
  users: { intake: SalesbuildrFeatureUser | null; opportunities: SalesbuildrFeatureUser | null };
  /** Opportunities AlgaPSA gave up saving. No names for a user limited to some clients. */
  stuckOpportunities: { total: number; names: string[] };
  /** False when the user may not see opportunities; that list is then hidden. */
  canSeeOpportunities: boolean;
  /** False when the user may not see stock; those settings are then hidden. */
  canSeeStock: boolean;
  /** Zone the screen shows times in: the user's, then the tenant's, then UTC. */
  timeZone: string;
}

function withoutStock(results: SalesbuildrLastResults, canSeeStock: boolean): SalesbuildrLastResults {
  if (canSeeStock) return results;
  const { stock: _stock, ...rest } = results;
  return rest;
}

const iso = (value: Date | null | undefined): string | null => (value ? new Date(value).toISOString() : null);

async function webhookStatus(tenant: string, integration: SalesbuildrIntegration | null): Promise<SalesbuildrWebhookStatus> {
  const secrets = await getSecretProviderInstance();
  return {
    enabled: Boolean(await secrets.getTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET)),
    url: `${getWebhookBaseUrl().replace(/\/$/, '')}${SALESBUILDR_WEBHOOK_PATH}?tenant=${tenant}`,
    header: SALESBUILDR_WEBHOOK_HEADER,
    events: [...SALESBUILDR_WEBHOOK_EVENTS],
    lastReceivedAt: iso(integration?.webhook_last_received_at),
    lastEvent: integration?.webhook_last_event ?? null,
    lastRefusedAt: iso(integration?.webhook_last_refused_at),
  };
}

type Feature = 'intake' | 'opportunities';

/** What a user needs so that the records made under their name can be made. */
function featurePermissions(settings: SalesbuildrSettings, feature: Feature): Array<[resource: string, verb: string]> {
  if (feature === 'intake') {
    const { createMissingProducts, oneTimeProducts } = settings.intake;
    return [
      ...orderedQuotePermissions({
        create_missing_products: createMissingProducts,
        new_ticket: oneTimeProducts === 'ticket_materials',
        // Any order may name a linked opportunity, and links outlive the setting that made them.
        opportunity: true,
      }),
      // To find the quote of an order that is imported again.
      ['billing', 'read'],
    ];
  }
  return [['opportunities', 'update'], ...(settings.opportunities.createInAlgaPsa ? [['opportunities', 'create'] as [string, string]] : [])];
}

/** The first permission this user lacks, or null. */
async function missingPermission(user: IUserWithRoles, settings: SalesbuildrSettings, feature: Feature): Promise<string | null> {
  for (const [resource, verb] of featurePermissions(settings, feature)) {
    if (!await hasPermission(user, resource, verb)) return `${resource}:${verb}`;
  }
  return null;
}

async function featureUser(
  tenant: string, settings: SalesbuildrSettings, feature: Feature, userId = settings[feature].userId,
): Promise<SalesbuildrFeatureUser | null> {
  if (!settings[feature].enabled) return null;
  const user = userId ? await getUserWithRoles(userId, tenant) as IUserWithRoles | null : null;
  if (!user) return { name: null, usable: false };
  return {
    name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email,
    usable: !user.is_inactive && user.user_type === 'internal' && await missingPermission(user, settings, feature) === null,
  };
}

async function stuckFor({ user, tenant, knex }: ActionContext, integration: SalesbuildrIntegration | null): Promise<SalesbuildrStatus['stuckOpportunities']> {
  if (!integration?.settings.opportunities.enabled || !await hasPermission(user, 'opportunities', 'read')) return { total: 0, names: [] };
  const stuck = await stuckOpportunities(knex, { tenant, realm: integration.host });
  if (stuck.total === 0) return stuck;
  const { narrowed } = await (await createClientScopeContext(knex, tenant, user)).narrowing('client', 'c');
  return narrowed ? { ...stuck, names: [] } : stuck;
}

async function ordersFor({ user, tenant, knex }: ActionContext, integration: SalesbuildrIntegration): Promise<OrderSummary> {
  const scope: LinkScope = { tenant, realm: integration.host };
  return orderSummary(knex, scope, await visibleOrderIds(knex, scope, user));
}

export const getSalesbuildrStatus = action('read', async (context): Promise<SalesbuildrStatus> => {
  const { user, tenant, knex } = context;
  const integration = await getSalesbuildrIntegration(knex, tenant);
  const canSeeStock = await hasPermission(user, 'inventory', 'read');
  return {
    configured: integration !== null,
    host: integration?.host ?? null,
    hasApiKey: Boolean(await getSalesbuildrApiKey(tenant)),
    isActive: integration?.is_active ?? false,
    setupCompleted: Boolean(integration?.setup_completed_at),
    running: integration ? isRunLive(integration) : false,
    syncStatus: integration?.sync_status ?? 'idle',
    syncError: integration?.sync_error ?? null,
    lastSyncAt: iso(integration?.last_sync_at),
    results: withoutStock(integration?.last_results ?? {}, canSeeStock),
    counts: integration ? await countLinks(knex, { tenant, realm: integration.host }) : null,
    settings: integration
      ? canSeeStock ? integration.settings : { ...integration.settings, stock: { ...integration.settings.stock, locationIds: null, locationMap: {} } }
      : null,
    choices: await settingsChoices(knex, tenant, { locations: canSeeStock }),
    webhook: await webhookStatus(tenant, integration),
    orders: integration && await hasPermission(user, 'billing', 'read') ? await ordersFor(context, integration) : null,
    users: {
      intake: integration && await featureUser(tenant, integration.settings, 'intake'),
      opportunities: integration && await featureUser(tenant, integration.settings, 'opportunities'),
    },
    stuckOpportunities: await stuckFor(context, integration),
    canSeeOpportunities: await hasPermission(user, 'opportunities', 'read'),
    canSeeStock,
    timeZone: await resolveEffectiveTimeZone(knex, tenant, user.user_id),
  };
});

/**
 * Store the address and key and leave the integration inactive: only a passing
 * test activates it. If saving the row fails, the previous key is put back.
 */
export const saveSalesbuildrConnectionAction = action('update', async ({ tenant, knex }, input: { host: string; apiKey?: string }) => {
  const host = normalizeSalesbuildrHost(input?.host);
  const newKey = input?.apiKey?.trim() ? validateSalesbuildrApiKey(input.apiKey) : null;
  const secrets = await getSecretProviderInstance();
  let previous: string | null = null;
  let changed = false;
  let moved = false;
  let turnedOff = false;
  try {
    await knex.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:salesbuildr:configuration`]);
      previous = await getSalesbuildrApiKey(tenant);
      const existing = await getSalesbuildrIntegration(trx, tenant);
      // A key belongs to one account and must never be sent to another.
      moved = existing !== null && existing.host !== host;
      turnedOff = moved && (existing!.settings.intake.enabled || existing!.settings.opportunities.enabled);
      if (!newKey && (!previous || moved)) {
        throw new SalesbuildrError('missing_api_key', 'Enter the Salesbuildr API key.');
      }
      if (newKey) {
        await secrets.setTenantSecret(tenant, SALESBUILDR_API_KEY_SECRET, newKey);
        changed = true;
      }
      await saveSalesbuildrConnection(trx, tenant, host);
    });
  } catch (error) {
    if (changed) await secrets.setTenantSecret(tenant, SALESBUILDR_API_KEY_SECRET, previous);
    throw error;
  }
  // The old account's webhook must not reach the new one.
  if (moved) await secrets.setTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET, null);
  await convergeSchedule(tenant);
  return { saved: true, turnedOff };
});

/** One cheap read with the stored key; success activates exactly what was tested. */
export const testSalesbuildrConnection = action('update', async ({ tenant, knex }) => {
  const integration = await requireIntegration(knex, tenant);
  const client = await buildSalesbuildrClient(tenant, integration.host, { deadline: Date.now() + INTERACTIVE_DEADLINE_MS, reserve: 0 });
  const categories = await client.listCategories();
  if (!Array.isArray(categories)) throw new SalesbuildrError('bad_response', 'Salesbuildr sent a response AlgaPSA could not read.');
  if (!await activateSalesbuildr(knex, integration)) {
    throw new SalesbuildrError('configuration_changed', 'The configuration changed during the test.');
  }
  await convergeSchedule(tenant);
  // The first run only matches records; nothing is created before the review.
  await queueFollowUp(integration);
  return { connected: true };
});

export const disconnectSalesbuildr = action('update', async ({ tenant, knex }) => {
  await deactivateSalesbuildr(knex, tenant);
  const secrets = await getSecretProviderInstance();
  await secrets.setTenantSecret(tenant, SALESBUILDR_API_KEY_SECRET, null);
  await secrets.setTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET, null);
  await clearSalesbuildrWebhookState(knex, tenant);
  await convergeSchedule(tenant);
  return { disconnected: true };
});

// ── Settings ──────────────────────────────────────────────────────────────

export const saveSalesbuildrSettingsAction = action('update', async ({ user, tenant, knex }, input: SalesbuildrSettings) => {
  const integration = await requireIntegration(knex, tenant);
  const canSeeStock = await hasPermission(user, 'inventory', 'read');
  // Stock settings the user cannot see are kept as they are, not blanked.
  const { settings: current } = integration;
  const settings = await validateSettings(knex, tenant, canSeeStock ? input : { ...input, stock: current.stock }, {
    userId: user.user_id,
    current,
    // Against the new settings: they may need more than the current user is allowed to do.
    keeps: async (feature, next) => (await featureUser(tenant, next, feature, current[feature].userId))?.usable ?? false,
  });
  for (const feature of ['intake', 'opportunities'] as const) {
    // Records made from Salesbuildr will be this user's, so this user must be allowed to make them.
    if (!settings[feature].enabled || settings[feature].userId !== user.user_id) continue;
    const missing = await missingPermission(user, settings, feature);
    if (missing) throw new SalesbuildrError('forbidden', `Permission denied: ${missing} is required.`);
  }
  await saveSalesbuildrSettings(knex, tenant, settings);
  await convergeSchedule(tenant);
  return { saved: true };
});

export const listSalesbuildrCategories = action('read', async ({ tenant, knex }) => {
  const integration = await requireActive(knex, tenant);
  const client = await buildSalesbuildrClient(tenant, integration.host, { deadline: Date.now() + INTERACTIVE_DEADLINE_MS, reserve: 0 });
  const categories = await client.listCategories();
  return {
    categories: (Array.isArray(categories) ? categories : [])
      .filter((category) => category?.id && !category.deletedAt)
      .map((category) => ({ id: String(category.id), name: String(category.name ?? category.id) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
});

/**
 * Pipeline stages to choose from before the first sync has read any. The API
 * has no list of stages, so they come from the opportunities changed last.
 */
export const listSalesbuildrStages = action('read', async ({ user, tenant, knex }): Promise<{ stages: Array<{ id: string; name: string }> }> => {
  await requireRead(user, 'opportunities');
  const integration = await requireActive(knex, tenant);
  const client = await buildSalesbuildrClient(tenant, integration.host, { deadline: Date.now() + INTERACTIVE_DEADLINE_MS, reserve: 0 });
  const stages = new Map((await seenStages(knex, tenant)).map(({ id, name }) => [id, name]));
  for (const { stageId, stageName } of (await client.listOpportunityPage(0, 500)).map(reduceOpportunity)) {
    if (stageId) stages.set(stageId, stageName ?? stages.get(stageId) ?? stageId);
  }
  return { stages: [...stages].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)) };
});

// ── Runs ──────────────────────────────────────────────────────────────────

export const syncSalesbuildrNow = action('update', async ({ tenant, knex }) => {
  const integration = await requireActive(knex, tenant);
  if (isRunLive(integration)) throw new SalesbuildrError('already_running', 'A sync is already running.');
  await queueSync(integration, 'manual');
  return { queued: true };
});

export const finishSalesbuildrSetup = action('update', async ({ tenant, knex }) => {
  const integration = await requireActive(knex, tenant);
  if (integration.last_results.client?.outcome !== 'ok' || isRunLive(integration)) {
    throw new SalesbuildrError('already_running', 'Matching has not finished yet.');
  }
  if (await completeSalesbuildrSetup(knex, tenant)) await queueFollowUp(integration);
  return { completed: true };
});

// ── Mapping manager ───────────────────────────────────────────────────────

const entitySchema = z.enum(['client', 'contact', 'service', 'opportunity']);
const ENTITY_PERMISSION: Record<SalesbuildrEntity, string> = { client: 'client', contact: 'contact', service: 'service', opportunity: 'opportunities' };

/**
 * The AlgaPSA ids this user may see, or null for all of them. A client scope
 * narrows the rows in SQL, so totals and pages come from the narrowed set.
 */
async function visibleIds({ user, tenant, knex }: ActionContext, entity: SalesbuildrEntity, search: string): Promise<string[] | null> {
  const term = `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const db = tenantDb(knex, tenant);
  if (entity === 'service') {
    if (!search) return null;
    return db.table('service_catalog')
      .where((query: Knex.QueryBuilder) => { query.whereILike('service_name', term).orWhereILike('sku', term); })
      .limit(1000).pluck('service_id');
  }
  const clientScope = await createClientScopeContext(knex, tenant, user);
  if (entity === 'opportunity') {
    const narrowing = await clientScope.narrowing('client', 'c');
    if (!narrowing.narrowed && !search) return null;
    const query = db.table('opportunities');
    if (narrowing.narrowed) query.whereIn('client_id', await narrowing.apply(db.table('clients as c')).pluck('c.client_id'));
    if (search) query.whereILike('title', term).limit(1000);
    return query.pluck('opportunity_id');
  }
  const narrowing = await clientScope.narrowing(entity, 'r');
  if (!narrowing.narrowed && !search) return null;
  const [table, id, names] = entity === 'client'
    ? ['clients as r', 'r.client_id', ['r.client_name']] as const
    : ['contacts as r', 'r.contact_name_id', ['r.full_name', 'r.email']] as const;
  const query = narrowing.apply(db.table(table));
  if (search) {
    query.where((inner: Knex.QueryBuilder) => { for (const name of names) inner.orWhereILike(name, term); }).limit(1000);
  }
  return query.pluck(id);
}

async function authorizeRecord(context: ActionContext, entity: SalesbuildrEntity, algaId: string): Promise<void> {
  await requireRead(context.user, ENTITY_PERMISSION[entity]);
  if (entity === 'service') return;
  const scope = await createClientScopeContext(context.knex, context.tenant, context.user);
  const missing = () => new SalesbuildrError('not_found', 'This record is not in the Salesbuildr mapping.');
  if (entity !== 'opportunity') {
    if (!await scope.permits(entity, algaId)) throw missing();
    return;
  }
  const opportunity = await tenantDb(context.knex, context.tenant).table('opportunities').where({ opportunity_id: algaId }).first('client_id');
  if (!opportunity || !await scope.permits('client', opportunity.client_id)) throw missing();
}

const listSchema = z.object({
  entity: entitySchema,
  filter: z.enum(RECORD_FILTERS).default('all'),
  search: z.string().trim().max(200).default(''),
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
});

export const listSalesbuildrRecords = action('read', async (context, input: z.input<typeof listSchema>): Promise<{ rows: SalesbuildrRecordRow[]; total: number }> => {
  const parsed = listSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid list request.');
  const { entity, filter, search, page, pageSize } = parsed.data;
  await requireRead(context.user, ENTITY_PERMISSION[entity]);
  const integration = await requireIntegration(context.knex, context.tenant);
  const scope: LinkScope = { tenant: context.tenant, realm: integration.host };
  const list = await listRecords(context.knex, scope, entity, { filter, page, pageSize, onlyIds: await visibleIds(context, entity, search) });
  if (entity !== 'service' || await hasPermission(context.user, 'inventory', 'read')) return list;
  return { ...list, rows: list.rows.map((row) => ({ ...row, stockIssue: null })) };
});

const decisionSchema = z.object({
  entity: entitySchema,
  algaId: z.string().uuid(),
  decision: z.discriminatedUnion('type', [
    z.object({ type: z.literal('link'), externalId: z.string().trim().min(1).max(200), externalName: z.string().max(300).nullable().optional() }),
    z.object({ type: z.literal('create') }),
    z.object({ type: z.literal('exclude') }),
    z.object({ type: z.literal('retry') }),
  ]),
});

/** Store the decision; the worker carries it out on its next run. */
export const decideSalesbuildrRecord = action('update', async (context, input: z.input<typeof decisionSchema>) => {
  const parsed = decisionSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid mapping decision.');
  const { entity, algaId, decision } = parsed.data;
  await authorizeRecord(context, entity, algaId);
  const integration = await requireActive(context.knex, context.tenant);
  await decideRecord(context.knex, { tenant: context.tenant, realm: integration.host }, entity, algaId, decision);
  return { saved: true };
});

export const confirmSalesbuildrMatches = action('update', async (context, input: { entity: SalesbuildrEntity }) => {
  const entity = entitySchema.safeParse(input?.entity);
  if (!entity.success) throw new SalesbuildrError('invalid_settings', 'Invalid record type.');
  await requireRead(context.user, ENTITY_PERMISSION[entity.data]);
  const integration = await requireActive(context.knex, context.tenant);
  return confirmSingleMatches(
    context.knex, { tenant: context.tenant, realm: integration.host }, entity.data, await visibleIds(context, entity.data, ''),
  );
});

/** Find a Salesbuildr record to point an AlgaPSA record at. */
export const searchSalesbuildrRecords = action('update', async (context, input: { entity: SalesbuildrEntity; query: string }) => {
  const parsed = z.object({ entity: entitySchema, query: z.string().trim().min(2).max(200) }).safeParse(input);
  if (!parsed.success) return { results: [] };
  const { entity, query } = parsed.data;
  await requireRead(context.user, ENTITY_PERMISSION[entity]);
  const integration = await requireActive(context.knex, context.tenant);
  const client = await buildSalesbuildrClient(context.tenant, integration.host, { deadline: Date.now() + INTERACTIVE_DEADLINE_MS, reserve: 0 });
  return { results: await client.search(entity, query) };
});

// ── Webhook ───────────────────────────────────────────────────────────────

/**
 * The secret the admin types into the webhook in Salesbuildr, created on first
 * use. Replacing it makes AlgaPSA refuse deliveries until Salesbuildr has the new one.
 */
export const getSalesbuildrWebhookSecret = action('update', async ({ tenant, knex }, input?: { replace?: boolean }) => {
  await requireActive(knex, tenant);
  const secrets = await getSecretProviderInstance();
  const stored = await secrets.getTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET);
  if (stored && input?.replace !== true) return { secret: stored };
  const secret = randomBytes(32).toString('hex');
  await secrets.setTenantSecret(tenant, SALESBUILDR_WEBHOOK_SECRET, secret);
  await clearSalesbuildrWebhookState(knex, tenant);
  return { secret };
});

// ── Orders ────────────────────────────────────────────────────────────────

const orderListSchema = z.object({
  attentionOnly: z.boolean().default(false),
  page: z.number().int().min(1).max(100_000).default(1),
  pageSize: z.number().int().min(1).max(100).default(10),
});

export const listSalesbuildrOrders = action('read', async ({ user, tenant, knex }, input: z.input<typeof orderListSchema>): Promise<{ rows: SalesbuildrOrderRow[]; total: number }> => {
  const parsed = orderListSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid list request.');
  await requireRead(user, 'billing');
  const integration = await requireIntegration(knex, tenant);
  const scope: LinkScope = { tenant, realm: integration.host };
  return listOrders(knex, scope, { ...parsed.data, onlyIds: await visibleOrderIds(knex, scope, user) });
});

const notWaiting = () => new SalesbuildrError('not_found', 'This order is not waiting to be imported.');

/** An order of a client outside the user's scope is refused like one that does not exist. */
async function authorizeOrder({ user, knex }: ActionContext, scope: LinkScope, externalId: string): Promise<void> {
  await requireRead(user, 'billing');
  const visible = await visibleOrderIds(knex, scope, user);
  if (visible && !visible.includes(externalId)) throw notWaiting();
}

const orderIdSchema = z.object({ externalId: z.string().min(1).max(200) });

/** Read the order from Salesbuildr again and import it. */
export const retrySalesbuildrOrder = action('update', async (context, input: z.input<typeof orderIdSchema>) => {
  const parsed = orderIdSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid order.');
  const integration = await requireActive(context.knex, context.tenant);
  const scope: LinkScope = { tenant: context.tenant, realm: integration.host };
  await authorizeOrder(context, scope, parsed.data.externalId);
  if (!await retryInbound(context.knex, scope, parsed.data.externalId)) throw notWaiting();
  // A run in progress looks for waiting orders when it ends.
  if (!isRunLive(integration)) await queueFollowUp(integration, 'retry');
  return { queued: true };
});

export const ignoreSalesbuildrOrder = action('update', async (context, input: z.input<typeof orderIdSchema>) => {
  const parsed = orderIdSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid order.');
  const integration = await requireActive(context.knex, context.tenant);
  const scope: LinkScope = { tenant: context.tenant, realm: integration.host };
  await authorizeOrder(context, scope, parsed.data.externalId);
  if (!await ignoreInbound(context.knex, scope, parsed.data.externalId)) throw notWaiting();
  return { ignored: true };
});

/** Read the opportunities AlgaPSA gave up on again and save them. */
export const retrySalesbuildrOpportunities = action('update', async ({ user, tenant, knex }) => {
  await requireRead(user, 'opportunities');
  const integration = await requireActive(knex, tenant);
  await retryStuckOpportunities(knex, { tenant, realm: integration.host });
  if (!isRunLive(integration)) await queueFollowUp(integration, 'retry');
  return { queued: true };
});

// ── Opportunity conflicts ─────────────────────────────────────────────────

/** The conflict's opportunity, checked against what this user may see. */
async function authorizeConflict(context: ActionContext, scope: LinkScope, linkId: string): Promise<void> {
  const link = await linkQuery(context.knex, scope, 'opportunity').where({ id: linkId }).first('alga_entity_id');
  if (!link) throw new SalesbuildrError('not_found', 'This opportunity is not waiting for a decision.');
  await authorizeRecord(context, 'opportunity', link.alga_entity_id);
}

export const getSalesbuildrOpportunityConflict = action('read', async (context, input: { linkId: string }): Promise<OpportunityConflictView> => {
  const parsed = z.object({ linkId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid opportunity.');
  await requireRead(context.user, 'opportunities');
  const integration = await requireActive(context.knex, context.tenant);
  const scope: LinkScope = { tenant: context.tenant, realm: integration.host };
  await authorizeConflict(context, scope, parsed.data.linkId);
  return getOpportunityConflict(context.knex, scope, parsed.data.linkId, integration.settings.opportunities.stageMap);
});

const choiceSchema = z.enum(['alga', 'salesbuildr', 'leave']);
const seenSchema = z.string().max(200);
const resolutionSchema = z.object({
  linkId: z.string().uuid(),
  choices: z.object({ progress: choiceSchema.optional(), value: choiceSchema.optional() }).strict(),
  seen: z.object({ progress: seenSchema.optional(), value: seenSchema.optional() }).strict(),
  loss: z.object({ loss_reason: opportunityLossReasonSchema, loss_notes: z.string().trim().max(5000).nullable() }).strict().optional(),
});

/** Stores the choice; the sync that follows carries it out, under this user's name on the AlgaPSA side. */
export const resolveSalesbuildrOpportunityConflict = action('update', async (context, input: z.input<typeof resolutionSchema>) => {
  const parsed = resolutionSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'Invalid decision.');
  const { user, tenant, knex } = context;
  if (!await hasPermission(user, 'opportunities', 'update')) throw new SalesbuildrError('forbidden', 'Permission denied.');
  const integration = await requireActive(knex, tenant);
  const scope: LinkScope = { tenant, realm: integration.host };
  await authorizeConflict(context, scope, parsed.data.linkId);
  const { linkId, choices, seen, loss } = parsed.data;
  const decision = { linkId, choices, seen, ...(loss ? { loss: { loss_reason: loss.loss_reason, loss_notes: loss.loss_notes || null } } : {}) };
  await withTransaction(knex, (trx) => resolveOpportunityConflict(trx, scope, decision, integration.settings.opportunities.stageMap, user.user_id));
  await queueFollowUp(integration, 'retry');
  return { saved: true };
});
