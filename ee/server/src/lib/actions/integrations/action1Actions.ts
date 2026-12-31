'use server';

import { z } from 'zod';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { TIER_FEATURES, type IUserWithRoles } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { moveRmmOrganizationAssets } from '@alga-psa/shared/rmm/moveRmmOrganizationAssets';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createAssetReadContext, isAssetClientActionAllowed } from '@alga-psa/authorization/assetReadAuthorization';
import {
  ACTION1_ALERT_SIGNAL_IDS, ACTION1_CLIENT_ID_SECRET, ACTION1_CLIENT_SECRET_SECRET, ACTION1_INLINE_SOFTWARE_LIMIT,
  Action1Error, action1ErrorMessage, action1RegionForOrigin, action1RegionOrigin, action1RegionSchema,
  parseAction1Settings, validateAction1ClientId, validateAction1ClientSecret, type Action1AlertSignalId,
} from '../../integrations/action1/contracts';
import {
  buildAction1Client, clearAction1ClientCache, discoverAction1Organizations, runAction1DeviceSync, ACTION1_PROVIDER,
} from '../../integrations/action1/service';

/** Authenticated, tier-gated and permission-gated, with provider failures
 * mapped to messages written for the operator. */
function action<A extends unknown[], R>(permission: 'read' | 'update', handler: (user: IUserWithRoles, tenant: string, ...args: A) => Promise<R>) {
  return withAuth(async (user, { tenant }, ...args: A): Promise<{ success: true; data: R } | { success: false; error: string }> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_ASSETS);
    if (!await hasPermission(user, 'system_settings', permission)) return { success: false, error: 'Forbidden' };
    try { return { success: true, data: await handler(user, tenant, ...args) }; }
    catch (error) { return { success: false, error: action1ErrorMessage(error) }; }
  });
}

export const getAction1Settings = action('read', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const row = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id', 'instance_url', 'is_active', 'settings');
  const secrets = await getSecretProviderInstance();
  const [clientId, clientSecret] = await Promise.all([
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET),
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET),
  ]);
  const mappings: Array<{
    mapping_id: string; external_organization_name: string; external_organization_id: string;
    client_id: string | null; contact_assignment_mode: string; last_synced_at: string | null;
  }> = row ? await db.table('rmm_organization_mappings').where({ integration_id: row.integration_id })
    .select('mapping_id', 'external_organization_name', 'external_organization_id', 'client_id', 'contact_assignment_mode', 'last_synced_at')
    .orderBy('external_organization_name') : [];
  // Only presence; never the credential values.
  return {
    isActive: Boolean(row?.is_active), region: action1RegionForOrigin(row?.instance_url),
    integrationId: (row?.integration_id as string | undefined) ?? null,
    hasClientId: Boolean(clientId), hasClientSecret: Boolean(clientSecret), mappings,
    alerts: parseAction1Settings(row?.settings).alerts,
  };
});

/**
 * Converge the recurring rmm-alert-reconciliation / rmm-device-sync jobs right
 * after the desired state changes, instead of waiting for the 15-minute
 * maintenance tick. Best effort: the periodic reconciler is the authority.
 */
// LEVERAGE: pattern rmm-provider-registration — each provider's connect/disconnect action re-invokes the schedule reconciler by hand
async function convergePollingSchedulesBestEffort(): Promise<void> {
  try {
    const { reconcileRmmPollingSchedules } = await import('@alga-psa/jobs/handlers/rmmAlertPollingHandlers');
    const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
    await reconcileRmmPollingSchedules(await initializeJobRunner());
  } catch {
    // The periodic reconciler converges schedules on its next tick.
  }
}

/**
 * The four condition signals are opt-in per integration, each with its own
 * grace period. They are stored under `settings.action1.alerts` and merged in
 * place so the device-sync schedule block is untouched.
 *
 * `settings.alertPolling.enabled` is derived from them rather than being a
 * second control: it is the flag both `reconcileRmmPollingSchedules` and
 * `rmmAlertReconciliationHandler` gate on, and for Action1 there is nothing to
 * reconcile unless at least one signal is on. Turning the last signal off
 * retires the schedule instead of leaving an empty poll behind.
 */
export const updateAction1AlertSettings = action('update', async (_user, tenant, input: {
  signals: Partial<Record<Action1AlertSignalId, { enabled: boolean; graceMinutes: number }>>;
}) => {
  const signal = z.object({ enabled: z.boolean(), graceMinutes: z.number().int().min(0).max(7 * 24 * 60) });
  // One optional entry per known signal: the write merges, so a caller may send
  // a single signal. (A z.record keyed by the enum would demand all four.)
  const parsed = z.object({
    signals: z.strictObject(Object.fromEntries(ACTION1_ALERT_SIGNAL_IDS.map(id => [id, signal.optional()]))),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Invalid Action1 alert settings.');
  const changed = Object.fromEntries(
    Object.entries(parsed.data.signals).filter(([, value]) => value !== undefined),
  );
  const { knex } = await createTenantKnex();
  await knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:configuration`]);
    const db = tenantDb(trx, tenant);
    const row = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).forUpdate().first('integration_id', 'settings');
    if (!row) throw new Action1Error('Action1 is not configured.');
    const settings = (typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings ?? {}) as Record<string, unknown>;
    const own = (settings.action1 ?? {}) as Record<string, unknown>;
    const alerts = { ...((own.alerts ?? {}) as Record<string, unknown>), ...changed };
    const anySignalEnabled = ACTION1_ALERT_SIGNAL_IDS.some(
      id => (alerts[id] as { enabled?: unknown } | undefined)?.enabled === true,
    );
    // Merge, never replace: intervalMinutes and lastPolledAt belong to the
    // shared polling block and must survive a signal change.
    const alertPolling = { ...((settings.alertPolling ?? {}) as Record<string, unknown>), enabled: anySignalEnabled };
    const next = { ...settings, alertPolling, action1: { ...own, alerts } };
    await db.table('rmm_integrations').where({ integration_id: row.integration_id })
      .update({ settings: JSON.stringify(next), updated_at: trx.fn.now() });
  });
  await convergePollingSchedulesBestEffort();
  return { saved: true };
});

/**
 * One reconciliation cycle on demand. The derived schedule runs every fifteen
 * minutes, which is right for steady state and useless as feedback: an admin
 * who has just enabled a signal needs to see whether it finds anything. Same
 * cycle the job runs, so it opens and resolves exactly what the schedule would
 * — plus the re-offer of outages recorded without a ticket, which makes this
 * the retry an admin reaches for after writing their first alert rule.
 */
export const runAction1AlertCheck = action('update', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  const integration = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ provider: ACTION1_PROVIDER }).first('integration_id', 'is_active', 'settings');
  if (!integration) throw new Action1Error('Action1 is not configured.');
  if (!integration.is_active) throw new Action1Error('Test the Action1 connection before checking conditions.');
  const settings = parseAction1Settings(integration.settings);
  if (!ACTION1_ALERT_SIGNAL_IDS.some(id => settings.alerts[id].enabled)) {
    throw new Action1Error('Enable and save at least one condition signal first.');
  }
  const [alerts, { buildRmmAlertPipelineDeps }, { action1AlertFetcher }] = await Promise.all([
    import('@alga-psa/shared/rmm/alerts'),
    import('@alga-psa/integrations/lib/rmm/alerts/pipelineDeps'),
    import('../../integrations/action1/alerts/reconciliationFetcher'),
  ]);
  // The job registers this through a guarded @enterprise import; reached from
  // here the module is already the EE one, so register it directly.
  alerts.registerRmmAlertFetcher(ACTION1_PROVIDER, action1AlertFetcher);
  const result = await alerts.runRmmAlertReconciliation(
    { knex, deps: buildRmmAlertPipelineDeps() },
    { tenantId: tenant, integrationId: integration.integration_id, provider: ACTION1_PROVIDER, retryUnticketed: true },
  );
  return {
    opened: result.ticketed,
    recorded: result.recordedWithoutTicket,
    resolved: result.resolved,
    warnings: result.warnings.length,
  };
});

export const saveAction1Configuration = action('update', async (_user, tenant, input: { region: string; clientId?: string; clientSecret?: string }) => {
  const parsed = z.object({
    region: action1RegionSchema,
    clientId: z.string().trim().max(1024).optional(),
    clientSecret: z.string().trim().max(1024).optional(),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Select an Action1 region and enter the client ID and secret.');
  const instanceUrl = action1RegionOrigin(parsed.data.region);
  const { knex } = await createTenantKnex();
  const secrets = await getSecretProviderInstance();
  const previous: Record<string, string | null | undefined> = {};
  const changed: string[] = [];
  try {
    await knex.transaction(async trx => {
      // Serialize credential changes even before an integration row exists.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:configuration`]);
      previous[ACTION1_CLIENT_ID_SECRET] = await secrets.getTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET);
      previous[ACTION1_CLIENT_SECRET_SECRET] = await secrets.getTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET);
      const clientId = validateAction1ClientId(parsed.data.clientId || previous[ACTION1_CLIENT_ID_SECRET]);
      const clientSecret = validateAction1ClientSecret(parsed.data.clientSecret || previous[ACTION1_CLIENT_SECRET_SECRET]);
      const db = tenantDb(trx, tenant);
      const existing = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first();
      if (existing && existing.instance_url !== instanceUrl) {
        const mapping = await db.table('rmm_organization_mappings').where({ integration_id: existing.integration_id }).first('mapping_id');
        if (mapping) throw new Action1Error('The region cannot change after organizations have been discovered. Use a separate integration environment.');
        if (!parsed.data.clientId || !parsed.data.clientSecret) throw new Action1Error('Enter a new client ID and secret when changing the Action1 region.');
      }
      if (parsed.data.clientId) {
        await secrets.setTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET, clientId);
        changed.push(ACTION1_CLIENT_ID_SECRET);
      }
      if (parsed.data.clientSecret) {
        await secrets.setTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET, clientSecret);
        changed.push(ACTION1_CLIENT_SECRET_SECRET);
      }
      // Saving credentials sends no request and schedules nothing; a passing
      // connection test is what activates the integration.
      await db.table('rmm_integrations').insert({
        tenant, provider: ACTION1_PROVIDER, instance_url: instanceUrl, is_active: false,
        settings: JSON.stringify({ deviceSync: { enabled: false }, alertPolling: { enabled: false } }),
      }).onConflict(['tenant', 'provider']).merge({ instance_url: instanceUrl, is_active: false, updated_at: new Date().toISOString() });
    });
  } catch (error) {
    for (const name of changed) await secrets.setTenantSecret(tenant, name, previous[name] ?? null);
    throw error;
  }
  return { saved: true };
});

export const testAction1Connection = action('update', async (_user, tenant) => {
  const { knex, integration, client } = await buildAction1Client(tenant);
  const organizations = await client.listOrganizations({ limit: 1, priority: 'interactive' });
  const activated = await tenantDb(knex, tenant).table('rmm_integrations')
    .where({ integration_id: integration.integration_id, instance_url: integration.instance_url, updated_at: integration.configuration_version })
    .update({ is_active: true, connected_at: knex.fn.now(), updated_at: knex.fn.now() });
  if (!activated) throw new Action1Error('The Action1 configuration changed during the connection test. Please test again.');
  // Activation is what makes any Action1 schedule eligible.
  await convergePollingSchedulesBestEffort();
  return { reachable: true, organizations: organizations.length };
});

export const syncAction1Organizations = action('update', async (_user, tenant) => ({ organizations: await discoverAction1Organizations(tenant) }));

export const updateAction1Mapping = action('update', async (user, tenant, input: {
  mappingId: string; clientId: string | null; assignByUser: boolean; expectedClientId?: string | null;
}) => {
  const parsed = z.object({
    mappingId: z.string().uuid(), clientId: z.string().uuid().nullable(),
    expectedClientId: z.string().uuid().nullable().optional(), assignByUser: z.boolean(),
  }).safeParse(input);
  if (!parsed.success) throw new Action1Error('Invalid organization mapping.');
  const { mappingId, clientId, assignByUser } = parsed.data;
  const { knex } = await createTenantKnex();
  await withTransaction(knex, async trx => {
    const db = tenantDb(trx, tenant);
    const integration = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id');
    if (!integration) throw new Action1Error('Action1 is not configured.');
    const mapping = await db.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mappingId }).forUpdate().first();
    if (!mapping) throw new Action1Error('Organization mapping not found.');
    if (parsed.data.expectedClientId !== undefined && mapping.client_id !== parsed.data.expectedClientId) {
      throw new Action1Error('The organization mapping changed. Reload settings before changing its client.');
    }
    if (clientId) {
      if (!await db.table('clients').where({ client_id: clientId }).first('client_id')) throw new Action1Error('Client not found.');
      const clientScope = await createClientScopeContext(trx, tenant, user);
      if (!await clientScope.permits('client', clientId)) throw new Action1Error('Permission denied: Cannot map this client.');
    }
    const clientChanged = clientId !== mapping.client_id;
    if (clientChanged && !await hasPermission(user, 'asset', 'update')) throw new Action1Error('Permission denied: Cannot move assets.');
    await db.table('rmm_organization_mappings').where({ mapping_id: mappingId }).update({
      client_id: clientId, contact_assignment_mode: assignByUser ? 'auto' : 'off',
      ...(clientChanged ? { default_contact_id: null, billing_profile_id: null } : {}), updated_at: trx.fn.now(),
    });
    if (clientChanged && clientId) await moveRmmOrganizationAssets(trx, tenant, {
      integrationId: integration.integration_id, provider: ACTION1_PROVIDER,
      externalOrganizationId: mapping.external_organization_id, newClientId: clientId, actorUserId: user.user_id,
    });
  });
  return { saved: true };
});

/**
 * Listing and ingest run inline — seeing the endpoints land is what the button
 * is for — but the software rotation is capped to ACTION1_INLINE_SOFTWARE_LIMIT
 * endpoints. The uncapped rotation of 50 is one throttled call each, at least
 * 150 seconds at the default rate, which a hosted request would never survive:
 * the proxy would time out while the sync carried on and the admin would be
 * shown a failure. The capped remainder follows on the scheduled rotation, on
 * the next manual sync (oldest first, so repeats make progress) or at once from
 * an asset's own Refresh, and the result message says so.
 */
export const syncAction1Devices = action('update', async (user, tenant) => {
  if (!await hasPermission(user, 'asset', 'create') || !await hasPermission(user, 'asset', 'update')) {
    throw new Action1Error('Permission denied: Cannot sync assets.');
  }
  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, tenant);
  const integration = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('integration_id');
  if (!integration) throw new Action1Error('Action1 is not configured.');
  const mappings: Array<{ client_id: string | null }> = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id }).whereNotNull('client_id').select('client_id');
  const context = await createAssetReadContext(knex, tenant, user);
  for (const mapping of mappings) {
    if (mapping.client_id && !await isAssetClientActionAllowed(knex, tenant, context, mapping.client_id, 'update')) {
      throw new Action1Error('Permission denied: Cannot sync assets for every mapped organization.');
    }
  }
  const result = await runAction1DeviceSync(tenant, { softwareLimit: ACTION1_INLINE_SOFTWARE_LIMIT });
  return {
    created: result.created, updated: result.updated, skipped: result.skipped, failed: result.failed,
    softwareSynced: result.softwareSynced, softwareFailed: result.softwareFailed,
    softwareLimit: ACTION1_INLINE_SOFTWARE_LIMIT,
  };
});

export const disconnectAction1 = action('update', async (_user, tenant) => {
  const { knex } = await createTenantKnex();
  await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: ACTION1_PROVIDER })
    .update({ is_active: false, connected_at: null, updated_at: knex.fn.now() });
  const secrets = await getSecretProviderInstance();
  await secrets.setTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET, null);
  await secrets.setTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET, null);
  // A disconnect must not leave this process holding a usable bearer token.
  clearAction1ClientCache(tenant);
  // Retire the schedules now rather than letting them fail for 15 minutes.
  await convergePollingSchedulesBestEffort();
  return { disconnected: true };
});
