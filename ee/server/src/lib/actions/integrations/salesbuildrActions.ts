'use server';

import type { Knex } from 'knex';
import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, resolveEffectiveTimeZone, tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import { TierAccessError } from '@alga-psa/licensing';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import {
  SALESBUILDR_API_KEY_SECRET,
  SALESBUILDR_SYNC_JOB,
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
  listRecords,
  settingsChoices,
  validateSettings,
  RECORD_FILTERS,
  type SalesbuildrRecordRow,
  type SettingsChoices,
} from '@alga-psa/ee-salesbuildr/lib/admin';
import { buildSalesbuildrClient, getSalesbuildrApiKey } from '@alga-psa/ee-salesbuildr/lib/connection';
import { countLinks, type LinkCounts, type LinkScope } from '@alga-psa/ee-salesbuildr/lib/links';
import {
  activateSalesbuildr,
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
async function queueSync(integration: SalesbuildrIntegration, trigger: 'manual' | 'setup'): Promise<void> {
  const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
  const runner = await initializeJobRunner();
  await runner.scheduleJob(SALESBUILDR_SYNC_JOB, { tenantId: integration.tenant, integrationId: integration.integration_id, trigger });
}

/**
 * The run that follows a connection test or the end of setup. What the admin
 * asked for is already saved, so a job runner that is briefly away must not be
 * reported as a failure: the schedule starts the same run within its interval.
 */
async function queueFollowUp(integration: SalesbuildrIntegration): Promise<void> {
  try {
    await queueSync(integration, 'setup');
  } catch (error) {
    logger.warn('[salesbuildr] first run not queued; the schedule will start it', {
      tenant: integration.tenant, error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ── Connection ────────────────────────────────────────────────────────────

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

export const getSalesbuildrStatus = action('read', async ({ user, tenant, knex }): Promise<SalesbuildrStatus> => {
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
    lastSyncAt: integration?.last_sync_at ? new Date(integration.last_sync_at).toISOString() : null,
    results: withoutStock(integration?.last_results ?? {}, canSeeStock),
    counts: integration ? await countLinks(knex, { tenant, realm: integration.host }) : null,
    settings: integration
      ? canSeeStock ? integration.settings : { ...integration.settings, stock: { ...integration.settings.stock, locationIds: null, locationMap: {} } }
      : null,
    choices: await settingsChoices(knex, tenant, { locations: canSeeStock }),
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
  try {
    await knex.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:salesbuildr:configuration`]);
      previous = await getSalesbuildrApiKey(tenant);
      const existing = await getSalesbuildrIntegration(trx, tenant);
      // A key belongs to one account and must never be sent to another.
      if (!newKey && (!previous || (existing && existing.host !== host))) {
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
  await convergeSchedule(tenant);
  return { saved: true };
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
  await convergeSchedule(tenant);
  return { disconnected: true };
});

// ── Settings ──────────────────────────────────────────────────────────────

export const saveSalesbuildrSettingsAction = action('update', async ({ user, tenant, knex }, input: SalesbuildrSettings) => {
  const integration = await requireIntegration(knex, tenant);
  const canSeeStock = await hasPermission(user, 'inventory', 'read');
  // Stock settings the user cannot see are kept as they are, not blanked.
  const settings = await validateSettings(knex, tenant, canSeeStock ? input : { ...input, stock: integration.settings.stock });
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

const entitySchema = z.enum(['client', 'contact', 'service']);
const ENTITY_PERMISSION: Record<SalesbuildrEntity, string> = { client: 'client', contact: 'contact', service: 'service' };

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
  const narrowing = await (await createClientScopeContext(knex, tenant, user)).narrowing(entity, 'r');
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
  if (!await scope.permits(entity, algaId)) throw new SalesbuildrError('not_found', 'This record is not in the Salesbuildr mapping.');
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
